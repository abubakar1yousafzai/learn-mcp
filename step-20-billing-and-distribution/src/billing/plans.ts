import type { ServerContext } from "@modelcontextprotocol/server";
import { SHARED_DATABASE } from "../../db/databases";
import { type DbClient, withTenant } from "../db/tenant";
import { tenantOf } from "../tenant/context";

// Step 20: each company's plan, in Neon (db/migrations/0019_billing.sql).
//
// Billing lives in the SHARED database for every company, enterprise ones
// too, like the tenants table: a plan is about the customer, not about where
// its sales data is. So these helpers open their transaction there with
// withTenant (the step 6 helper), always with the company from the verified
// token, never from tool input. Row-level security then shows and accepts
// only that company's rows, exactly as forTenant does for sales data.

export type PlanCode = "free" | "team" | "business";
export const PAID_PLANS = ["team", "business"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

export type Plan = {
  code: PlanCode;
  name: string;
  price_cents: number;
  monthly_credits: number;
  stripe_lookup_key: string | null;
};

// Only these subscription statuses give a paid plan's limits. past_due,
// unpaid, canceled, incomplete and the rest count as Free until Stripe says
// the payment went through.
const PAYING = new Set(["active", "trialing"]);

export type CompanyPlan = {
  /** The plan whose limits apply now: Free unless the subscription is paying. */
  effective: PlanCode;
  /** The plan on record, and Stripe's status for it. */
  plan_code: PlanCode;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  current_period_end: string | null;
};

// For tools: a transaction on the billing tables, for the signed-in company.
export async function forBilling<T>(ctx: ServerContext, work: (db: DbClient) => Promise<T>): Promise<T> {
  return withTenant(tenantOf(ctx).orgId, work, SHARED_DATABASE);
}

// For code with a company it has already verified: the webhook (a company
// found from its own record of a Checkout session, companyForCheckoutSession),
// startCheckout (the company from the verified token, or from a signed
// upgrade link whose membership was just re-read), and the plan check.
export async function forBillingOf<T>(company: string, work: (db: DbClient) => Promise<T>): Promise<T> {
  return withTenant(company, work, SHARED_DATABASE);
}

export async function readPlan(db: DbClient, code: string): Promise<Plan | null> {
  const { rows } = await db.query<Plan>(
    "select code, name, price_cents, monthly_credits, stripe_lookup_key from plans where code = $1",
    [code],
  );
  return rows[0] ?? null;
}

export async function planForLookupKey(db: DbClient, lookupKey: string): Promise<Plan | null> {
  const { rows } = await db.query<Plan>(
    "select code, name, price_cents, monthly_credits, stripe_lookup_key from plans where stripe_lookup_key = $1",
    [lookupKey],
  );
  return rows[0] ?? null;
}

// The company's plan. No row means it never paid: Free.
export async function readCompanyPlan(db: DbClient, company: string): Promise<CompanyPlan> {
  const { rows } = await db.query<{
    plan_code: PlanCode;
    status: string;
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    current_period_end: Date | null;
  }>(
    `select plan_code, status, stripe_customer_id, stripe_subscription_id, current_period_end
       from company_plans where org_id = $1`,
    [company],
  );
  const row = rows[0];
  if (!row) {
    return { effective: "free", plan_code: "free", status: "active", stripe_customer_id: null, stripe_subscription_id: null, current_period_end: null };
  }
  return {
    effective: PAYING.has(row.status) ? row.plan_code : "free",
    plan_code: row.plan_code,
    status: row.status,
    stripe_customer_id: row.stripe_customer_id,
    stripe_subscription_id: row.stripe_subscription_id,
    current_period_end: row.current_period_end ? row.current_period_end.toISOString() : null,
  };
}

// The record the webhook trusts: this Checkout session is this company's,
// for this plan, started by this user.
export async function recordCheckoutSession(
  db: DbClient,
  session: { company: string; sessionId: string; plan: PaidPlan; createdBy: string },
): Promise<void> {
  await db.query(
    "insert into checkout_sessions (session_id, org_id, plan_code, created_by) values ($1, $2, $3, $4)",
    [session.sessionId, session.company, session.plan, session.createdBy],
  );
}
