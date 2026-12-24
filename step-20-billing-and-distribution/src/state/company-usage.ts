import { DurableObject } from "cloudflare:workers";
import type { PlanCode } from "../billing/plans";

// Step 20: one Durable Object per company, named org:<orgId>
// (src/state/company-usage-client.ts). It counts the credits the company has
// used this month, and keeps a short-lived copy of the company's plan so the
// plan check doesn't read Neon on every call.
//
// Why a Durable Object: the count is shared by every member of the company,
// on every chat and client, and must never go over the limit when twenty
// calls arrive at once. An object runs one call at a time, and consume()
// reads, decides and writes with no `await` in between, so two calls can't
// both take the last credits. KV can be a minute stale and has no such
// guarantee; a Neon row lock would add a database round trip to every call.
//
// Neon stays the source of truth for the PLAN (company_plans, changed only by
// Stripe's webhook). This object only counts USAGE, plus the cached plan,
// which the webhook clears when the plan changes (forgetPlan).
//
// Storage: SQLite-backed, read and written with the synchronous KV API.

export type UsageOwner = { orgId: string };

// The plan as the check needs it. effective is the plan whose limits apply
// now: Free unless the subscription is paying (src/billing/plans.ts).
export type PlanLimits = { effective: PlanCode; name: string; monthly_credits: number };

export type Consumed =
  | { allowed: true; used: number; limit: number }
  | { allowed: false; used: number; limit: number };

const OWNER_KEY = "owner";
const PLAN_KEY = "plan";
const usageKey = (period: string) => `usage:${period}`;

// How long the cached plan is trusted. The webhook clears it at once when
// the plan changes; this is only a safety net if that clear ever fails.
export const PLAN_CACHE_MS = 5 * 60_000;
// How many months of counts to keep (this month and the last one, for
// get_my_plan around the turn of the month); older ones are deleted.
const KEEP_PERIODS = 2;

type CachedPlan = PlanLimits & { at: number };

export class CompanyUsage extends DurableObject<Env> {
  // Defence in depth, as in UserState: the object remembers its first company
  // and refuses any other, so a wrongly built name can't read or spend
  // another company's credits.
  private claim(caller: UsageOwner): void {
    const kv = this.ctx.storage.kv;
    const stored = kv.get<UsageOwner>(OWNER_KEY);
    if (stored === undefined) {
      kv.put(OWNER_KEY, { orgId: caller.orgId });
      return;
    }
    if (stored.orgId !== caller.orgId) throw new Error("This usage counter belongs to another company.");
  }

  // The cached plan, or null when there is none or it is too old.
  cachedPlan(caller: UsageOwner): PlanLimits | null {
    this.claim(caller);
    const cached = this.ctx.storage.kv.get<CachedPlan>(PLAN_KEY);
    if (!cached || cached.at < Date.now() - PLAN_CACHE_MS) return null;
    const { at: _at, ...plan } = cached;
    return plan;
  }

  rememberPlan(caller: UsageOwner, plan: PlanLimits): void {
    this.claim(caller);
    this.ctx.storage.kv.put(PLAN_KEY, { ...plan, at: Date.now() } satisfies CachedPlan);
  }

  // Called by the webhook after it changes the plan in Neon, so the next call
  // reads the new plan.
  forgetPlan(caller: UsageOwner): void {
    this.claim(caller);
    this.ctx.storage.kv.delete(PLAN_KEY);
  }

  // Takes `credits` from this month's allowance if they fit, all in one step.
  // A refused call takes nothing. A call of 0 credits is always allowed.
  consume(caller: UsageOwner, period: string, credits: number, limit: number): Consumed {
    this.claim(caller);
    const kv = this.ctx.storage.kv;
    const key = usageKey(period);
    const used = kv.get<number>(key) ?? 0;
    if (credits > 0 && used + credits > limit) return { allowed: false, used, limit };
    if (credits > 0) {
      kv.put(key, used + credits);
      this.dropOldPeriods(period);
    }
    return { allowed: true, used: used + credits, limit };
  }

  // Gives credits back for a call that did nothing (an error, or a question
  // for the user): src/billing/plan-check.ts. Never below zero.
  refund(caller: UsageOwner, period: string, credits: number): void {
    this.claim(caller);
    if (credits <= 0) return;
    const kv = this.ctx.storage.kv;
    const key = usageKey(period);
    kv.put(key, Math.max(0, (kv.get<number>(key) ?? 0) - credits));
  }

  used(caller: UsageOwner, period: string): number {
    this.claim(caller);
    return this.ctx.storage.kv.get<number>(usageKey(period)) ?? 0;
  }

  private dropOldPeriods(current: string): void {
    const kv = this.ctx.storage.kv;
    const periods = [...kv.list<number>({ prefix: "usage:" })].map(([key]) => key.slice("usage:".length)).sort();
    for (const period of periods.slice(0, Math.max(0, periods.length - KEEP_PERIODS))) {
      if (period !== current) kv.delete(usageKey(period));
    }
  }
}
