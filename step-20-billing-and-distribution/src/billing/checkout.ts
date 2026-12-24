import { env } from "cloudflare:workers";
import { BILLING_CANCELLED_PATH, BILLING_DONE_PATH } from "./pages";
import { forBillingOf, type PaidPlan, type Plan, readCompanyPlan, readPlan, recordCheckoutSession } from "./plans";
import { createCheckoutSession, priceIdFor } from "./stripe";

// Step 20: a Stripe Checkout page for the signed-in company: from the
// upgrade_plan tool (the company and user from the verified token), or from
// the signed upgrade link (src/billing/upgrade-link.ts, which re-reads the
// user's membership first). The caller checks the role before this runs.
//
// The order matters:
//   1. Stripe makes the session (its id and its page URL).
//   2. The server records "session cs_... is company X's, for plan P" in Neon.
//   3. Only then is the URL handed back.
// If step 2 fails, the user never sees the URL, so nobody can pay through a
// session the webhook wouldn't recognise.

export type CheckoutStart =
  | { ok: true; plan: Plan; url: string }
  | { ok: false; reason: "already_on_plan" | "change_paid_plan" | "unknown_plan"; current: string };

export async function startCheckout(who: { orgId: string; userId: string }, planCode: PaidPlan): Promise<CheckoutStart> {
  const { orgId, userId } = who;

  // What the company has now, and the plan asked for (read before Stripe is
  // called, so a refusal costs no API call).
  const { current, plan } = await forBillingOf(orgId, async (db) => ({
    current: await readCompanyPlan(db, orgId),
    plan: await readPlan(db, planCode),
  }));
  if (!plan || !plan.stripe_lookup_key) return { ok: false, reason: "unknown_plan", current: current.effective };
  if (current.effective === planCode) return { ok: false, reason: "already_on_plan", current: current.effective };
  // Moving between Team and Business changes a running subscription, which a
  // new Checkout would duplicate. That is done on Stripe's own billing page.
  if (current.effective !== "free") return { ok: false, reason: "change_paid_plan", current: current.effective };

  const priceId = await priceIdFor(plan.stripe_lookup_key);
  const base = env.BETTER_AUTH_URL.replace(/\/+$/, "");
  const session = await createCheckoutSession({
    priceId,
    customerId: current.stripe_customer_id,
    successUrl: `${base}${BILLING_DONE_PATH}`,
    cancelUrl: `${base}${BILLING_CANCELLED_PATH}`,
  });

  await forBillingOf(orgId, (db) => recordCheckoutSession(db, { company: orgId, sessionId: session.id, plan: planCode, createdBy: userId }));
  return { ok: true, plan, url: session.url };
}
