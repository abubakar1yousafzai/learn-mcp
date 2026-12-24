import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { nextPlan, planUsage } from "../billing/plan-check";
import { type MyPlan, myPlanSchema as outputSchema } from "../schemas/plan";
import { tenantOf } from "../tenant/context";
import { PLAN_URI } from "../widgets/resources";
import { storageError } from "./errors";

// Step 20: the company's plan and this month's credits, for any member. It
// costs no credits (src/billing/credits.ts), so it works even at the limit.
//
// Shown in the plan widget (widgets/src/plan/): a usage bar and the reset
// date. The widget holds no checkout and decides nothing about payment: an
// upgrade is asked for in the chat (upgrade_plan), and Stripe's own page
// takes the payment.

const inputSchema = z.object({});

const PRICES: Record<MyPlan["plan"], string> = { free: "$0.00", team: "$29.00", business: "$99.00" };

export function registerGetMyPlan(server: McpServer): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get my plan",
      description:
        "Show the signed-in user's company plan (Free, Team or Business), how many of this month's credits it has used " +
        "and has left, and when they reset (00:00 UTC on the 1st). Use it when the user asks about their plan, usage or " +
        "limits, or after a 402 plan-limit error, and a minute after they pay, to see whether the upgrade went through. " +
        "Each tool call costs credits (most 1 or 2, a report 5 a month covered); this one costs none.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: PLAN_URI } },
    },
    async (_args, ctx) => {
      let usage: Awaited<ReturnType<typeof planUsage>>;
      try {
        usage = await planUsage(ctx);
      } catch (error) {
        return storageError("get_my_plan", error);
      }
      const upgradeTo = nextPlan(usage.plan.effective);
      const isAdmin = tenantOf(ctx).role === "admin";
      const left = Math.max(0, usage.limit - usage.used);
      const result: MyPlan = {
        plan: usage.plan.effective,
        plan_name: usage.plan.name,
        price_per_month: PRICES[usage.plan.effective],
        period: usage.period,
        credits_used: usage.used,
        credits_limit: usage.limit,
        credits_left: left,
        resets_at: usage.resets_at,
        can_upgrade: isAdmin && upgradeTo !== null,
        upgrade_to: upgradeTo,
      };
      const upgradeNote =
        upgradeTo === null
          ? ""
          : isAdmin
            ? " The user can upgrade to Team ($29 a month, 10,000 credits) if they ask: call upgrade_plan."
            : " Only an owner or admin can upgrade the plan.";
      return {
        content: [
          {
            type: "text",
            text:
              `${usage.plan.name} plan (${PRICES[usage.plan.effective]} a month): ${usage.used.toLocaleString("en-US")} of ` +
              `${usage.limit.toLocaleString("en-US")} credits used in ${usage.period}, ${left.toLocaleString("en-US")} left, ` +
              `resets ${usage.resets_at}.${upgradeNote}`,
          },
        ],
        structuredContent: result,
      };
    },
  ).update({
    // Set through update() because registerAppTool's config type doesn't
    // list scopeChallenge yet; the SDK reads it the same way.
    scopeChallenge: requireScopes(SCOPES.read),
  });
}
