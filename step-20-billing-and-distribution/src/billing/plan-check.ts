import { env } from "cloudflare:workers";
import { isInputRequiredResult, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { errorForLog } from "../db/log-error";
import type { Consumed, PlanLimits } from "../state/company-usage";
import { companyUsageFor } from "../state/company-usage-client";
import { tenantOf } from "../tenant/context";
import { confirm } from "../tools/confirm";
import { toolError } from "../tools/errors";
import { creditsFor, hasCredits } from "./credits";
import { forBillingOf, type PaidPlan, type PlanCode, readCompanyPlan, readPlan } from "./plans";
import { upgradeLink } from "./upgrade-link";

// Step 20: the check of who has paid (book lesson 20.15), on the server, at
// the start of EVERY tool call, after the token check (the MCP handler) and
// the per-user rate limits (src/server.ts installs this wrapper last, so it
// runs just before the tool). Never in a skill, a description or a widget: a
// widget's tool call comes through here too.
//
// For each call:
//   1. its cost in credits (src/billing/credits.ts); 0 runs at once, always;
//   2. the company's plan: cached in its CompanyUsage object for a few
//      minutes, else read from Neon (company_plans, which only Stripe's
//      webhook changes) and cached;
//   3. if the call would use a large share of the month (10% or more, like a
//      year-long report on Free), the user confirms first, through the step 16
//      confirmation (a form-mode elicitation, or two calls), told how much of
//      the monthly limit it uses;
//   4. the CompanyUsage object takes the credits if they fit, in one step,
//      so twenty calls at once can't go past the limit;
//   5. if they don't fit: a clear tool error the model can recover from, with
//      an upgrade link that opens outside the chat (src/billing/upgrade-link.ts).
//
// A call that did nothing gets its credits back: an error, a question for the
// user (input_required) or a "confirm first" answer. You pay for work done.
//
// The company is always the verified token's (tenantOf). No tool takes a
// company or plan as input.

// From this share of the monthly limit, a call asks the user first.
export const CONFIRM_SHARE = 0.1;
// What the user types to confirm a large call.
const CONFIRM_WORD = "SPEND";
// Arguments left out of what a credit confirmation is bound to: the token
// itself, and generate_sales_report's own size question, so answering that
// question doesn't make the user confirm the credits a second time.
const UNBOUND_ARGS = new Set(["confirmation_token", "confirm_size"]);

// YYYY-MM, in UTC: credits reset at 00:00 UTC on the 1st.
export function currentPeriod(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function periodResetsAt(period: string): string {
  const [year, month] = period.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 1)).toISOString();
}

// Always 1 in a deployed Worker (cloudflare.config.ts); the tests raise it.
function creditScale(): number {
  const n = Number(env.PLAN_CREDIT_SCALE);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

export const limitOf = (plan: PlanLimits) => plan.monthly_credits * creditScale();

// The company's plan, from the cache or from Neon.
export async function loadPlan(ctx: ServerContext): Promise<PlanLimits> {
  const { stub, owner } = companyUsageFor(ctx);
  const cached = await stub.cachedPlan(owner);
  if (cached) return cached;
  const plan = await readPlanLimits(owner.orgId);
  await stub.rememberPlan(owner, plan);
  return plan;
}

export async function readPlanLimits(orgId: string): Promise<PlanLimits> {
  return forBillingOf(orgId, async (db) => {
    const company = await readCompanyPlan(db, orgId);
    const plan = await readPlan(db, company.effective);
    if (!plan) throw new Error(`The ${company.effective} plan is missing from the plans table.`);
    return { effective: company.effective, name: plan.name, monthly_credits: plan.monthly_credits };
  });
}

// ---- Authority at run time, for background work ----------------------------

// Bigger is more: a report or import started on Team may finish on Team or
// Business, never on Free.
const PLAN_RANK: Record<PlanCode, number> = { free: 0, team: 1, business: 2 };

// For a report or import that was queued on a paid plan: the plan the company
// is on NOW, read from Neon (never the cache), if it is smaller than the one
// the work was started on; otherwise null. Called right before each
// consequential step, like the membership re-check, because a subscription
// can be cancelled while the work waits. Work started on Free, or recorded
// before step 20 (no plan), has nothing to lose: null.
export async function planEndedSince(orgId: string, startedOn: PlanCode | undefined): Promise<PlanCode | null> {
  if (startedOn === undefined || startedOn === "free") return null;
  const now = await readPlanLimits(orgId);
  return PLAN_RANK[now.effective] < PLAN_RANK[startedOn] ? now.effective : null;
}

export function planEndedReason(startedOn: PlanCode, now: PlanCode, what: "report" | "import"): string {
  return (
    `Stopped: this ${what} was started on the company's ${startedOn} plan, which has ended (the company is on ${now} now), ` +
    `so it was not finished. ${what === "report" ? "Nothing was saved." : "Rows not yet saved were not imported."} ` +
    "Start it again on the current plan if it still fits."
  );
}

// The next plan up, for an upgrade link. Moving from Team to Business changes
// a running subscription, which a new Checkout would duplicate, so only Free
// gets a link (upgrade_plan refuses the same way).
export function nextPlan(current: PlanCode): PaidPlan | null {
  return current === "free" ? "team" : null;
}

const resetLabel = (period: string) =>
  new Date(periodResetsAt(period)).toLocaleString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }) + ", 00:00 UTC";

async function limitReached(ctx: ServerContext, tool: string, plan: PlanLimits, check: Consumed, cost: number, period: string) {
  const tenant = tenantOf(ctx);
  console.log(JSON.stringify({ event: "plan_limit_reached", tool, orgId: tenant.orgId, plan: plan.effective, used: check.used, limit: check.limit, cost }));
  const head =
    `402 Plan limit reached: this call needs ${cost} credit${cost === 1 ? "" : "s"}, and the company has used ` +
    `${check.used.toLocaleString("en-US")} of its ${check.limit.toLocaleString("en-US")} credits on the ${plan.name} plan this month ` +
    `(it resets ${resetLabel(period)}). Nothing was done.`;
  const next = nextPlan(plan.effective);
  let advice: string;
  if (next === null) {
    advice =
      plan.effective === "business"
        ? " Business is the largest plan. Tell the user the credits come back when the month resets."
        : " Moving from Team to Business isn't available in the chat yet. Tell the user the credits come back when the month resets.";
  } else if (tenant.role === "admin") {
    let link: string | null = null;
    try {
      link = await upgradeLink(tenant, next);
    } catch (error) {
      console.error(JSON.stringify({ event: "upgrade_link_unavailable", error: errorForLog(error) }));
    }
    advice =
      ` The user is an admin and can upgrade to the Team plan ($29 a month, 10,000 credits)` +
      (link ? `: give them this link to open in their browser (it works for 30 minutes): ${link} . ` : ". ") +
      "Or, if they ask you to, call upgrade_plan. Never ask for card details in the chat. Calls that cost no credits " +
      "(get_my_plan, get_report_status, get_import_status, view_draft) still work.";
  } else {
    advice =
      " Only a company owner or admin can upgrade the plan: tell the user to ask one of them. Calls that cost no " +
      "credits (get_my_plan, get_report_status, get_import_status, view_draft) still work.";
  }
  return toolError(head + advice);
}

// A call that did no work, so its credits go back.
function didNothing(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  if (isInputRequiredResult(result)) return true;
  const answer = result as { isError?: unknown; structuredContent?: Record<string, unknown> };
  if (answer.isError === true) return true;
  return answer.structuredContent?.needs_confirmation === true || answer.structuredContent?.confirmation_required === true;
}

type Callback = (...args: unknown[]) => unknown;

async function checkedCall(name: string, callback: Callback, args: unknown[]): Promise<unknown> {
  // The context is the last argument; the validated input the first, when
  // the tool has one.
  const ctx = args.at(-1) as ServerContext;
  const input = (args.length > 1 ? args[0] : {}) as Record<string, unknown>;
  const cost = creditsFor(name, input);
  if (cost === 0) return callback(...args);

  // If the plan or the counter can't be reached: a 1-credit read goes ahead
  // (logged, as the read limit does), anything heavier waits.
  const unavailable = (error: unknown) => {
    console.error(JSON.stringify({ event: "plan_check_unavailable", tool: name, error: errorForLog(error) }));
    return cost <= 1
      ? callback(...args)
      : toolError("The plan check could not be made just now, so nothing was done. Try the same call again in a minute.");
  };

  const { stub, owner } = companyUsageFor(ctx);
  const period = currentPeriod();
  let plan: PlanLimits;
  try {
    plan = await loadPlan(ctx);
  } catch (error) {
    return unavailable(error);
  }
  const limit = limitOf(plan);

  // A large share of the month: say how much, and ask first.
  if (cost >= limit * CONFIRM_SHARE) {
    let used: number;
    try {
      used = await stub.used(owner, period);
    } catch (error) {
      return unavailable(error);
    }
    if (used + cost > limit) return limitReached(ctx, name, plan, { allowed: false, used, limit }, cost, period);
    const share = Math.round((cost / limit) * 100);
    const bound = Object.fromEntries(Object.entries(input).filter(([key]) => !UNBOUND_ARGS.has(key)));
    const outcome = await confirm(
      ctx,
      {
        tool: name,
        args: bound,
        summary:
          `This ${name.replaceAll("_", " ")} call uses ${cost.toLocaleString("en-US")} credits: ${share}% of the ${plan.name} plan's ` +
          `${limit.toLocaleString("en-US")} credits a month. ${used.toLocaleString("en-US")} are used so far this month, so ` +
          `${(limit - used - cost).toLocaleString("en-US")} would be left until ${resetLabel(period)}.`,
        phrase: CONFIRM_WORD,
        phraseLabel: "the word",
      },
      typeof input.confirmation_token === "string" ? input.confirmation_token : undefined,
    );
    if (!outcome.confirmed) return outcome.result;
  }

  let check: Consumed;
  try {
    check = await stub.consume(owner, period, cost, limit);
  } catch (error) {
    return unavailable(error);
  }
  if (!check.allowed) return limitReached(ctx, name, plan, check, cost, period);

  let result: unknown;
  try {
    result = await callback(...args);
  } catch (error) {
    await stub.refund(owner, period, cost).catch(() => undefined);
    throw error;
  }
  if (didNothing(result)) {
    await stub.refund(owner, period, cost).catch((error: unknown) =>
      console.error(JSON.stringify({ event: "plan_refund_failed", tool: name, error: errorForLog(error) })),
    );
  }
  return result;
}

export function enforcePlan(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // any: registerTool has several overloads; arguments pass through unchanged.
  const wrapped = (name: string, config: any, callback: Callback) => {
    // A tool with no weight would be free without anyone deciding so: stop here.
    if (!hasCredits(name)) throw new Error(`Tool ${name} has no credit weight. Add it to CREDITS in src/billing/credits.ts.`);
    return register(name, config, ((...args: unknown[]) => checkedCall(name, callback, args)) as never);
  };
  server.registerTool = wrapped as typeof server.registerTool;
}

// For get_my_plan: the plan, this month's usage and when it resets.
export async function planUsage(ctx: ServerContext): Promise<{ plan: PlanLimits; used: number; limit: number; period: string; resets_at: string }> {
  const plan = await loadPlan(ctx);
  const { stub, owner } = companyUsageFor(ctx);
  const period = currentPeriod();
  const used = await stub.used(owner, period);
  return { plan, used, limit: limitOf(plan), period, resets_at: periodResetsAt(period) };
}

