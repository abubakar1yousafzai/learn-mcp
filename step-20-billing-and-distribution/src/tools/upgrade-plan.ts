import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { inputRequired, inputResponse, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { startCheckout } from "../billing/checkout";
import { PAID_PLANS } from "../billing/plans";
import { errorForLog } from "../db/log-error";
import { tenantOf } from "../tenant/context";
import { checkUrlState, CONFIRMATION_TTL_SECONDS, sealUrlState, supportsUrlElicitation } from "./confirm";
import { forbidden, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// Step 20: an upgrade link for the signed-in company's plan.
//
// The tool never takes payment and never asks for card details. It asks
// Stripe for a Checkout page (Stripe's own site, in the user's browser) and
// returns its link. The plan changes only when Stripe's signed webhook says
// the payment went through (src/billing/webhook.ts), never because this tool
// ran or the user says they paid.
//
// Owners and admins only: the role was read from the member table for this
// request, so a demoted admin is refused on their very next call.
//
// How the page reaches the user:
//   client declared URL-mode elicitation   input_required with a URL-mode
//                                          elicitation: the client offers to
//                                          open Stripe's page itself (never a
//                                          form asking for card details). The
//                                          retry, with the user's answer and
//                                          the sealed requestState (step 16's
//                                          helper, mode "url"), only reports
//                                          what happened: the plan still waits
//                                          for Stripe's webhook.
//   it didn't                              the plain Checkout link in the
//                                          result, for the user to open.

const inputSchema = z.object({
  plan: z
    .enum(PAID_PLANS, { error: 'plan must be "team" or "business".' })
    .describe('The paid plan to move the company to: "team" ($29 a month, 10,000 credits) or "business" ($99 a month, 50,000 credits).'),
});

const outputSchema = z.object({
  plan: z.enum(PAID_PLANS),
  price_per_month: z.string().describe("The plan's price, e.g. $29.00."),
  monthly_credits: z.number().int(),
  status: z
    .enum(["link", "opened", "declined"])
    .describe("link: give checkout_url to the user. opened: the client opened Stripe's page. declined: the user didn't open it."),
  checkout_url: z
    .string()
    .optional()
    .describe("Stripe's Checkout page, when status is link. The user opens it in their browser and pays there."),
});

const PRICES = { team: { price: "$29.00", credits: 10_000 }, business: { price: "$99.00", credits: 50_000 } } as const;

// The retry after a URL-mode elicitation: check the sealed requestState, then
// report the user's answer. Nothing is written and Stripe isn't called again.
async function afterElicitation(ctx: ServerContext, plan: (typeof PAID_PLANS)[number], state: string) {
  const refusal = await checkUrlState(ctx, { tool: "upgrade_plan", args: { plan } }, state);
  if (refusal) {
    return toolError(
      `Refused: the answer came back with a requestState that is not valid (${refusal}; it lasts ` +
        `${CONFIRMATION_TTL_SECONDS / 60} minutes and only for the same user and plan). Nothing was changed. ` +
        "Call upgrade_plan again without it for a new payment page.",
    );
  }
  const answer = inputResponse(ctx.mcpReq.inputResponses, "checkout");
  const opened = answer.kind === "elicit" && answer.action === "accept";
  const { price, credits } = PRICES[plan];
  return {
    content: [
      {
        type: "text" as const,
        text: opened
          ? "Stripe's Checkout page was opened in the user's browser. Their plan changes only when Stripe confirms the payment, " +
            "usually within a minute: call get_my_plan then to check. Don't say the plan has changed before that."
          : "The user didn't open the payment page, so nothing changed. Don't call upgrade_plan again unless they ask.",
      },
    ],
    structuredContent: { plan, price_per_month: price, monthly_credits: credits, status: opened ? ("opened" as const) : ("declined" as const) },
  };
}

export function registerUpgradePlan(server: McpServer): void {
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of the signed-in user's company from the Free plan to a paid plan (team or business). " +
        "Returns a link to Stripe's Checkout page: give it to the user to open in their browser and pay there. " +
        "Never ask the user for card details in the chat. The plan changes a minute or so after they pay, " +
        "when Stripe confirms it, not when they say they paid. Only company owners and admins may use this; for " +
        "anyone else it returns a permission error, so do not retry it.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // It makes a new Checkout session each time and calls Stripe, but changes
      // nothing by itself: no plan, no charge.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, ctx) => {
      // The second leg of a URL-mode elicitation: only report the answer.
      const state = ctx.mcpReq.requestState();
      if (typeof state === "string") {
        if (tenantOf(ctx).role !== "admin") return forbidden("upgrade the company's plan");
        return afterElicitation(ctx, plan, state);
      }

      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "upgrade_plan");
      if (limited) return limited;

      if (tenantOf(ctx).role !== "admin") return forbidden("upgrade the company's plan");

      let started: Awaited<ReturnType<typeof startCheckout>>;
      try {
        started = await startCheckout(tenantOf(ctx), plan);
      } catch (error) {
        console.error(JSON.stringify({ event: "upgrade_plan_failed", error: errorForLog(error) }));
        return toolError(
          "The payment page could not be prepared just now. Try the same call once more in a minute. " +
            "If it fails again, tell the user billing is having trouble; nothing was charged.",
        );
      }

      if (!started.ok) {
        if (started.reason === "already_on_plan") return toolError(`The company is already on the ${plan} plan, so there is nothing to upgrade.`);
        if (started.reason === "change_paid_plan") {
          return toolError(
            `The company is on the paid ${started.current} plan. Moving between paid plans is done on Stripe's billing ` +
              "page, not with a new checkout, so nothing was started. Tell the user that changing a paid plan is not available in the chat yet.",
          );
        }
        return toolError(`The ${plan} plan is not set up on this server. Tell the user billing is not configured yet.`);
      }

      const price = `$${(started.plan.price_cents / 100).toFixed(2)}`;

      // A client that can open a URL for the user gets it as an elicitation.
      if (supportsUrlElicitation(ctx)) {
        return inputRequired({
          inputRequests: {
            checkout: inputRequired.elicitUrl({
              message:
                `Open Stripe's secure Checkout page to move your company to the ${started.plan.name} plan (${price} a month, ` +
                `${started.plan.monthly_credits.toLocaleString("en-US")} credits). You pay on Stripe's site; nothing is charged ` +
                "until you confirm there. Your plan changes when Stripe confirms the payment.",
              url: started.url,
            }),
          },
          requestState: await sealUrlState(ctx, { tool: "upgrade_plan", args: { plan } }),
        });
      }

      return {
        content: [
          {
            type: "text",
            text:
              `Here is Stripe's Checkout page for the ${started.plan.name} plan (${price} a month, ` +
              `${started.plan.monthly_credits.toLocaleString("en-US")} credits): ${started.url}\n` +
              "Open it in your browser to pay on Stripe's site. Your plan changes when Stripe confirms the payment, usually within a minute.",
          },
        ],
        structuredContent: { plan, price_per_month: price, monthly_credits: started.plan.monthly_credits, status: "link" as const, checkout_url: started.url },
      };
    },
  );
}
