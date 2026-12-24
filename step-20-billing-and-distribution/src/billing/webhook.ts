import { z } from "zod";
import { companyForCheckoutSession } from "../db/billing-lookup";
import { errorForLog } from "../db/log-error";
import type { DbClient } from "../db/tenant";
import { companyUsageOf } from "../state/company-usage-client";
import { forBillingOf, planForLookupKey } from "./plans";
import { checkoutSessionForSubscription, verifyStripeSignature } from "./stripe";

// Step 20: POST /stripe/webhook, where Stripe tells this server that a
// payment went through or a subscription changed (src/index.ts routes it,
// outside /mcp and with no sign-in: Stripe has no user token).
//
// What it trusts, in order:
//   1. Stripe's signature on the raw body (src/billing/stripe.ts). Anything
//      unsigned, badly signed or older than five minutes gets 400.
//   2. Its own record of the Checkout session: the company comes from the
//      checkout_sessions row the upgrade_plan tool wrote for the signed-in
//      company, found with companyForCheckoutSession (one narrow lookup that
//      returns only the company for that session id). Never from the event's
//      metadata, client_reference_id or anything else a client could set.
//   3. That company, set as the tenant with withTenant (the step 6 helper)
//      before anything is read or changed, so row-level security keeps every
//      write to that one company.
//
// Each event runs once: its id is stored in stripe_events in the same
// transaction as the change, so a second delivery changes nothing. An event
// older than the last one applied to the company is recorded and ignored, so
// a late "updated" can't undo a newer "deleted" (Stripe doesn't promise
// order).
//
// Answers: 400 for a bad signature or body; 200 for every event it has dealt
// with, including ones it chose to ignore (a retry would change nothing);
// 500 when Neon or Stripe can't be reached, so Stripe retries later.

// Stripe events are a few kilobytes; anything far bigger is not one.
const MAX_BODY_BYTES = 256 * 1024;

const SUBSCRIPTION_STATUSES = ["active", "trialing", "past_due", "unpaid", "canceled", "incomplete", "incomplete_expired", "paused"] as const;
type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
const PAYING = new Set<string>(["active", "trialing"]);

// Only the fields this server reads. .loose() keeps the rest unread, so a
// field Stripe adds later doesn't break parsing.
const eventSchema = z
  .object({
    id: z.string().regex(/^evt_/),
    type: z.string().min(1).max(100),
    created: z.number().int().positive(),
    livemode: z.boolean(),
    data: z.object({ object: z.record(z.string(), z.unknown()) }),
  })
  .loose();
export type StripeEvent = z.infer<typeof eventSchema>;

const sessionSchema = z
  .object({
    id: z.string().regex(/^cs_/),
    mode: z.string(),
    payment_status: z.string(),
    customer: z.string().regex(/^cus_/).nullable().optional(),
    subscription: z.string().regex(/^sub_/).nullable().optional(),
  })
  .loose();

// A subscription item's price and, in newer API versions, its period end
// (older versions keep current_period_end on the subscription itself).
const subscriptionSchema = z
  .object({
    id: z.string().regex(/^sub_/),
    status: z.string(),
    customer: z.string().regex(/^cus_/).nullable().optional(),
    current_period_end: z.number().int().optional(),
    items: z.object({
      data: z
        .array(
          z
            .object({
              price: z.object({ lookup_key: z.string().nullable().optional() }).loose(),
              current_period_end: z.number().int().optional(),
            })
            .loose(),
        )
        .min(1),
    }),
  })
  .loose();
type Subscription = z.infer<typeof subscriptionSchema>;

const SUBSCRIPTION_EVENTS = new Set(["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]);

export type WebhookOutcome =
  | "applied"
  | "applied_awaiting_payment"
  | "duplicate"
  | "ignored_old"
  | "ignored_type"
  | "ignored_livemode"
  | "ignored_unknown_session"
  | "ignored_unknown_price"
  | "ignored_unknown_status"
  | "ignored_other_subscription"
  | "ignored_not_subscription";

function answer(status: number, outcome: WebhookOutcome | "bad_request" | "unavailable", extra: Record<string, unknown> = {}): Response {
  console.log(JSON.stringify({ event: "stripe_webhook", status, outcome, ...extra }));
  return Response.json({ received: status === 200, outcome }, { status });
}

export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return answer(400, "bad_request", { reason: "body too large" });

  // The raw text, exactly as Stripe sent it: the signature covers these bytes.
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return answer(400, "bad_request", { reason: "body too large" });
  const signature = await verifyStripeSignature(raw, request.headers.get("stripe-signature"));
  if (!signature.ok) return answer(400, "bad_request", { reason: signature.reason });

  let event: StripeEvent;
  try {
    event = eventSchema.parse(JSON.parse(raw));
  } catch {
    return answer(400, "bad_request", { reason: "not a Stripe event" });
  }
  const ids = { eventId: event.id, type: event.type };
  // Test mode only: a live event is never acted on.
  if (event.livemode) return answer(200, "ignored_livemode", ids);

  try {
    // Which Checkout session is this about? The company is found from it.
    let sessionId: string | null;
    if (event.type === "checkout.session.completed") {
      sessionId = sessionSchema.parse(event.data.object).id;
    } else if (SUBSCRIPTION_EVENTS.has(event.type)) {
      sessionId = await checkoutSessionForSubscription(subscriptionSchema.parse(event.data.object).id);
    } else {
      return answer(200, "ignored_type", ids);
    }

    const company = sessionId ? await companyForCheckoutSession(sessionId) : null;
    if (!company) return answer(200, "ignored_unknown_session", ids);

    const outcome = await forBillingOf(company, (db) => applyEvent(db, company, event));
    // The plan check caches the plan in the company's CompanyUsage object for
    // a few minutes: clear it, so the next call sees the new plan at once. A
    // failure here is only logged: the cache expires on its own.
    if (outcome.startsWith("applied")) {
      const usage = companyUsageOf(company);
      await usage.stub.forgetPlan(usage.owner).catch((error: unknown) =>
        console.error(JSON.stringify({ event: "plan_cache_clear_failed", error: errorForLog(error) })),
      );
    }
    return answer(200, outcome, { ...ids, orgId: company });
  } catch (error) {
    if (error instanceof z.ZodError) return answer(400, "bad_request", { ...ids, reason: "the event's object is not the expected shape" });
    console.error(JSON.stringify({ event: "stripe_webhook_failed", ...ids, error: errorForLog(error) }));
    return answer(500, "unavailable", ids);
  }
}

// Inside one transaction with the company set (forBillingOf). Exported for
// the billing tests, which call it the same way.
export async function applyEvent(db: DbClient, company: string, event: StripeEvent): Promise<WebhookOutcome> {
  // Lock the company's plan row (made if it never paid), so two events for
  // one company are applied one after the other, never interleaved.
  await db.query("insert into company_plans (org_id) values ($1) on conflict (org_id) do nothing", [company]);
  const current = (
    await db.query<{ status: string; stripe_subscription_id: string | null; last_event_at: Date | null }>(
      "select status, stripe_subscription_id, last_event_at from company_plans where org_id = $1 for update",
      [company],
    )
  ).rows[0];
  if (!current) throw new Error("company_plans row missing after insert");

  // Once per event id. A second delivery (or the same one twice at once)
  // finds the row and stops here.
  const created = new Date(event.created * 1000);
  const fresh = await db.query(
    `insert into stripe_events (event_id, org_id, type, stripe_created, outcome)
     values ($1, $2, $3, $4, 'pending') on conflict (event_id) do nothing returning event_id`,
    [event.id, company, event.type, created],
  );
  if (fresh.rowCount === 0) return "duplicate";

  let outcome: WebhookOutcome;
  if (current.last_event_at && created < current.last_event_at) {
    outcome = "ignored_old";
  } else if (event.type === "checkout.session.completed") {
    outcome = await applyCheckoutCompleted(db, company, sessionSchema.parse(event.data.object), created);
  } else {
    outcome = await applySubscription(db, company, event.type, subscriptionSchema.parse(event.data.object), current, created);
  }
  await db.query("update stripe_events set outcome = $2 where event_id = $1", [event.id, outcome]);
  return outcome;
}

async function applyCheckoutCompleted(
  db: DbClient,
  company: string,
  session: z.infer<typeof sessionSchema>,
  created: Date,
): Promise<WebhookOutcome> {
  // The plan comes from the server's own record of this session, never from
  // the event. Row-level security means only this company's record is found.
  const record = (
    await db.query<{ plan_code: string }>("select plan_code from checkout_sessions where session_id = $1", [session.id])
  ).rows[0];
  if (!record) return "ignored_unknown_session";
  if (session.mode !== "subscription") return "ignored_not_subscription";

  await db.query("update checkout_sessions set completed_at = coalesce(completed_at, now()) where session_id = $1", [session.id]);

  const paid = session.payment_status === "paid" || session.payment_status === "no_payment_required";
  if (!paid) {
    // Some payment methods confirm later; customer.subscription.updated then
    // brings the plan. Keep the ids so that event finds its way.
    await db.query(
      `update company_plans
          set stripe_customer_id = coalesce($2, stripe_customer_id),
              stripe_subscription_id = coalesce($3, stripe_subscription_id),
              last_event_at = $4, updated_at = now()
        where org_id = $1`,
      [company, session.customer ?? null, session.subscription ?? null, created],
    );
    return "applied_awaiting_payment";
  }

  await db.query(
    `update company_plans
        set plan_code = $2, status = 'active',
            stripe_customer_id = coalesce($3, stripe_customer_id),
            stripe_subscription_id = coalesce($4, stripe_subscription_id),
            last_event_at = $5, updated_at = now()
      where org_id = $1`,
    [company, record.plan_code, session.customer ?? null, session.subscription ?? null, created],
  );
  return "applied";
}

async function applySubscription(
  db: DbClient,
  company: string,
  type: string,
  sub: Subscription,
  current: { status: string; stripe_subscription_id: string | null },
  created: Date,
): Promise<WebhookOutcome> {
  // A company has one subscription. An event about a different one, while the
  // current one is paying, is about an old subscription: ignore it.
  if (current.stripe_subscription_id && current.stripe_subscription_id !== sub.id && PAYING.has(current.status)) {
    return "ignored_other_subscription";
  }

  const status = SUBSCRIPTION_STATUSES.includes(sub.status as SubscriptionStatus) ? (sub.status as SubscriptionStatus) : null;
  const ended = type === "customer.subscription.deleted" || status === "canceled" || status === "incomplete_expired";
  if (ended) {
    await db.query(
      `update company_plans
          set plan_code = 'free', status = 'canceled', stripe_subscription_id = null,
              current_period_end = null, last_event_at = $2, updated_at = now()
        where org_id = $1`,
      [company, created],
    );
    return "applied";
  }
  if (!status) return "ignored_unknown_status";

  // Which plan: the price the subscription is really billed at, by its lookup
  // key (a plan this server sells), not anything the client chose.
  const item = sub.items.data[0];
  const plan = item?.price.lookup_key ? await planForLookupKey(db, item.price.lookup_key) : null;
  if (!plan || plan.code === "free") return "ignored_unknown_price";

  const periodEnd = item?.current_period_end ?? sub.current_period_end;
  await db.query(
    `update company_plans
        set plan_code = $2, status = $3,
            stripe_customer_id = coalesce($4, stripe_customer_id),
            stripe_subscription_id = $5,
            current_period_end = $6,
            last_event_at = $7, updated_at = now()
      where org_id = $1`,
    [company, plan.code, status, sub.customer ?? null, sub.id, periodEnd ? new Date(periodEnd * 1000) : null, created],
  );
  return "applied";
}
