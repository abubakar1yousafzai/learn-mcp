import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forBillingOf, readCompanyPlan, recordCheckoutSession } from "../src/billing/plans";
import { hmacHex, SIGNATURE_TOLERANCE_SECONDS, verifyStripeSignature } from "../src/billing/stripe";
import { applyEvent, type StripeEvent } from "../src/billing/webhook";
import { BASE, setRole, signUpAndGetToken } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// Step 20, prompt 3: Stripe's webhook. No test calls Stripe: events are made
// up here and signed with the made-up secret from vitest.config.ts, the way
// Stripe signs real ones. The usage limit and cancellations of queued work are
// in test/billing.test.ts.

afterEach(() => {
  vi.restoreAllMocks();
});

const SECRET = env.STRIPE_WEBHOOK_SECRET;
let counter = 0;
const unique = (prefix: string) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}test`;

async function signed(body: string, at = Math.floor(Date.now() / 1000), secret = SECRET): Promise<string> {
  return `t=${at},v1=${await hmacHex(secret, `${at}.${body}`)}`;
}

function event(type: string, object: Record<string, unknown>, created = Math.floor(Date.now() / 1000)): StripeEvent {
  return { id: unique("evt_"), type, created, livemode: false, data: { object } };
}

function completed(sessionId: string, created?: number): StripeEvent {
  return event(
    "checkout.session.completed",
    { id: sessionId, mode: "subscription", payment_status: "paid", customer: unique("cus_"), subscription: unique("sub_") },
    created,
  );
}

function postWebhook(body: string, signature: string | null): Promise<Response> {
  return exports.default.fetch(`${BASE}/stripe/webhook`, {
    method: "POST",
    headers: { host: "localhost:8787", "content-type": "application/json", ...(signature === null ? {} : { "stripe-signature": signature }) },
    body,
  });
}

// A company id of its own for each test, and a Checkout session recorded
// against it, as upgrade_plan would.
async function companyWithSession(plan: "team" | "business" = "team"): Promise<{ company: string; sessionId: string }> {
  const company = unique("org");
  const sessionId = unique("cs_test_");
  await forBillingOf(company, (db) => recordCheckoutSession(db, { company, sessionId, plan, createdBy: "user-test" }));
  return { company, sessionId };
}

const planOf = (company: string) => forBillingOf(company, (db) => readCompanyPlan(db, company));

describe("Stripe's signature", () => {
  const body = JSON.stringify({ id: "evt_1", type: "ping" });

  it("accepts a body signed with the secret, now", async () => {
    expect(await verifyStripeSignature(body, await signed(body))).toEqual({ ok: true });
  });

  it("refuses a missing header, a wrong secret, a changed body and an old signature", async () => {
    expect((await verifyStripeSignature(body, null)).ok).toBe(false);
    expect((await verifyStripeSignature(body, await signed(body, undefined, "whsec_someone_else"))).ok).toBe(false);
    expect((await verifyStripeSignature(`${body} `, await signed(body))).ok).toBe(false);
    const old = Math.floor(Date.now() / 1000) - SIGNATURE_TOLERANCE_SECONDS - 10;
    expect((await verifyStripeSignature(body, await signed(body, old))).ok).toBe(false);
  });

  it("the webhook answers 400 to an unsigned or badly signed request, and changes nothing", async () => {
    const { company, sessionId } = await companyWithSession();
    const raw = JSON.stringify(completed(sessionId));
    expect((await postWebhook(raw, null)).status).toBe(400);
    expect((await postWebhook(raw, await signed(raw, undefined, "whsec_forged"))).status).toBe(400);
    expect((await planOf(company)).effective).toBe("free");
  });
});

describe("the webhook changes the plan of the company in its own record", () => {
  it("checkout.session.completed moves the recorded company to the recorded plan", async () => {
    const { company, sessionId } = await companyWithSession("business");
    const raw = JSON.stringify(completed(sessionId));
    const response = await postWebhook(raw, await signed(raw));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "applied" });
    const plan = await planOf(company);
    expect(plan).toMatchObject({ effective: "business", plan_code: "business", status: "active" });
    expect(plan.stripe_subscription_id).toMatch(/^sub_/);
  });

  it("ignores metadata naming another company: the session's record decides", async () => {
    const a = await companyWithSession("team");
    const b = await companyWithSession("team");
    const forged = completed(a.sessionId);
    (forged.data.object as Record<string, unknown>).metadata = { org_id: b.company };
    (forged.data.object as Record<string, unknown>).client_reference_id = b.company;
    const raw = JSON.stringify(forged);
    expect((await postWebhook(raw, await signed(raw))).status).toBe(200);
    expect((await planOf(a.company)).effective).toBe("team");
    expect((await planOf(b.company)).effective).toBe("free");
  });

  it("a session the server never recorded changes nothing", async () => {
    const raw = JSON.stringify(completed(unique("cs_test_")));
    const response = await postWebhook(raw, await signed(raw));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "ignored_unknown_session" });
  });

  it("the same signed event delivered twice through the webhook changes the plan once", async () => {
    const { company, sessionId } = await companyWithSession("team");
    const raw = JSON.stringify(completed(sessionId));
    const first = await postWebhook(raw, await signed(raw));
    const again = await postWebhook(raw, await signed(raw)); // Stripe's retry: same body, new signature
    expect(await first.json()).toMatchObject({ outcome: "applied" });
    expect(await again.json()).toMatchObject({ outcome: "duplicate" });
    const recorded = await withOwnerDb(
      async (db) => (await db.query("select count(*)::int as n from stripe_events where event_id = $1", [JSON.parse(raw).id])).rows[0].n,
    );
    expect(recorded).toBe(1);
    expect(await planOf(company)).toMatchObject({ effective: "team", status: "active" });
  });

  it("applies the same event once", async () => {
    const { company, sessionId } = await companyWithSession();
    const once = completed(sessionId);
    expect(await forBillingOf(company, (db) => applyEvent(db, company, once))).toBe("applied");
    expect(await forBillingOf(company, (db) => applyEvent(db, company, once))).toBe("duplicate");
  });

  it("ignores an event older than the last one applied", async () => {
    const { company, sessionId } = await companyWithSession();
    const now = Math.floor(Date.now() / 1000);
    const subscription = unique("sub_");
    const paid = completed(sessionId, now);
    (paid.data.object as Record<string, unknown>).subscription = subscription;
    expect(await forBillingOf(company, (db) => applyEvent(db, company, paid))).toBe("applied");

    // A cancellation, then a late "updated" from before it.
    const deleted = event("customer.subscription.deleted", { id: subscription, status: "canceled", items: { data: [{ price: { lookup_key: "stockroom_team_monthly" } }] } }, now + 60);
    const late = event("customer.subscription.updated", { id: subscription, status: "active", items: { data: [{ price: { lookup_key: "stockroom_team_monthly" } }] } }, now + 30);
    expect(await forBillingOf(company, (db) => applyEvent(db, company, deleted))).toBe("applied");
    expect(await forBillingOf(company, (db) => applyEvent(db, company, late))).toBe("ignored_old");
    expect(await planOf(company)).toMatchObject({ effective: "free", status: "canceled" });
  });

  it("a past_due subscription keeps its plan on record but gets Free's limits", async () => {
    const { company, sessionId } = await companyWithSession();
    const now = Math.floor(Date.now() / 1000);
    const subscription = unique("sub_");
    const paid = completed(sessionId, now);
    (paid.data.object as Record<string, unknown>).subscription = subscription;
    await forBillingOf(company, (db) => applyEvent(db, company, paid));
    const pastDue = event("customer.subscription.updated", { id: subscription, status: "past_due", items: { data: [{ price: { lookup_key: "stockroom_team_monthly" } }] } }, now + 10);
    expect(await forBillingOf(company, (db) => applyEvent(db, company, pastDue))).toBe("applied");
    expect(await planOf(company)).toMatchObject({ effective: "free", plan_code: "team", status: "past_due" });
  });
});

describe("upgrade_plan", () => {
  it("refuses a member who isn't an owner or admin, before calling Stripe or recording anything", async () => {
    const member = await signUpAndGetToken("Billing Member");
    await setRole(member, "member");
    const realFetch = globalThis.fetch;
    const stripeCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).hostname === "api.stripe.com") stripeCalls.push(url);
      return realFetch(input, init);
    });

    const result = await callTool(member, "upgrade_plan", { plan: "team" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins can upgrade the company's plan/);
    expect(stripeCalls).toEqual([]);
    const sessions = await withOwnerDb(
      async (db) => (await db.query("select count(*)::int as n from checkout_sessions where org_id = $1", [member.orgId])).rows[0].n,
    );
    expect(sessions).toBe(0);
    expect((await planOf(member.orgId)).effective).toBe("free");
  });
});
