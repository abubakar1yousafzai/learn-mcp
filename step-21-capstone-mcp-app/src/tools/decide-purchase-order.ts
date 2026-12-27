import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { nudgeApproval } from "../approval/client";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { DECISIONS, type Decision, type DecideResult, decide, getPurchaseOrder } from "../inventory/purchase-orders";
import { money, poLabel, type PurchaseOrder, STATUSES } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { confirm, confirmationTokenField } from "./confirm";
import { forbidden, storageError, toolError } from "./errors";
import { line, poNumber } from "./inventory-inputs";
import { checkWriteLimit } from "./write-limit";

// The manager's three decisions on a purchase order: approve, reject, cancel.
// Each is manager-only (role from the member table, re-read every request),
// needs the stockroom:admin scope, and is confirmed by the user typing the
// order's label (PO-12), because each commits money or ends an order.
//
// The decision is made here, in the request, where the role was just read
// and the user confirmed. Then the order's approval Workflow is told
// (src/approval/workflow.ts): after an approval it checks the approver is
// still a manager, marks the order sent and watches for it becoming overdue.

type Spec = {
  decision: Decision;
  tool: string;
  title: string;
  verb: string; // for the 403: "approve purchase orders"
  description: string;
  reasonRequired: boolean;
  summary: (order: PurchaseOrder, reason: string | null) => string;
};

const SPECS: Spec[] = [
  {
    decision: "approve",
    tool: "approve_purchase_order",
    title: "Approve a purchase order",
    verb: "approve purchase orders",
    description:
      "Approve a submitted purchase order of the signed-in user's company, committing its total. The user must " +
      "confirm by typing the order's label (e.g. PO-12); if their app can't ask, the first call returns a summary and a " +
      "confirmation_token to send back after they say yes. Show the order (get_purchase_order) first. Managers only: " +
      "for staff it returns a permission error, so do not retry it.",
    reasonRequired: false,
    summary: (o) =>
      `Approve ${poLabel(o.po_number)} to ${o.supplier}: ${o.line_count} line(s), total ${money(o.total_cents)}` +
      `${o.expected_date ? `, expected ${o.expected_date}` : ""}. This commits the money; the order then goes to the supplier.`,
  },
  {
    decision: "reject",
    tool: "reject_purchase_order",
    title: "Reject a purchase order",
    verb: "reject purchase orders",
    description:
      "Reject a submitted purchase order of the signed-in user's company, with a reason the person who made it will " +
      "see. The user must confirm by typing the order's label (e.g. PO-12). Managers only: for staff it returns a " +
      "permission error, so do not retry it.",
    reasonRequired: true,
    summary: (o, reason) => `Reject ${poLabel(o.po_number)} to ${o.supplier} (total ${money(o.total_cents)}), because: ${reason}. It can't be reopened.`,
  },
  {
    decision: "cancel",
    tool: "cancel_purchase_order",
    title: "Cancel a purchase order",
    verb: "cancel purchase orders",
    description:
      "Cancel a purchase order of the signed-in user's company that hasn't been received yet (submitted, approved, " +
      "sent or overdue). If it was already sent, tell the user to also tell the supplier. The user must confirm by " +
      "typing the order's label (e.g. PO-12). Managers only: for staff it returns a permission error, so do not retry it.",
    reasonRequired: false,
    summary: (o, reason) =>
      `Cancel ${poLabel(o.po_number)} to ${o.supplier} (${o.status}, total ${money(o.total_cents)})` +
      `${reason ? `, because: ${reason}` : ""}. It can't be reopened.` +
      (o.status === "submitted" ? "" : " The supplier may already have it: tell them too."),
  },
];

const outputSchema = z.object({
  po_number: z.number().int(),
  status: z.enum(STATUSES).describe("The order's status now."),
});

function register(server: McpServer, spec: Spec): void {
  const reason = line("reason", 500).describe(
    spec.reasonRequired ? "Why, in a sentence. The person who made the order sees it." : "Why, in a sentence. Optional.",
  );
  const inputSchema = z.object({
    po_number: poNumber,
    reason: spec.reasonRequired ? reason : reason.optional(),
    confirmation_token: confirmationTokenField,
  });

  server.registerTool(
    spec.tool,
    {
      title: spec.title,
      description: spec.description,
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.admin),
      // Ends or commits an order (destructive); the same decision twice is
      // refused the second time, changing nothing more (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: { po_number: number; reason?: string; confirmation_token?: string }, ctx) => {
      const limited = await checkWriteLimit(ctx, spec.tool);
      if (limited) return limited;
      const { orgId, userId, role } = tenantOf(ctx);
      if (role !== "manager") return forbidden(spec.verb);

      const label = poLabel(args.po_number);
      let order: PurchaseOrder | null;
      try {
        order = await forTenant(ctx, (db) => getPurchaseOrder(db, orgId, userId, args.po_number));
      } catch (error) {
        return storageError(spec.tool, error);
      }
      if (!order) return toolError(`There is no ${label} in this company. Check the number with list_purchase_orders.`);
      const from: readonly string[] = DECISIONS[spec.decision].from;
      if (!from.includes(order.status)) return toolError(`${label} is ${order.status}, so it can't be ${DECISIONS[spec.decision].to} now.`);

      // Only when the decision would work, ask the user to confirm it.
      const why = args.reason ?? null;
      const outcome = await confirm(
        ctx,
        {
          tool: spec.tool,
          args: { po_number: args.po_number, reason: why },
          summary: spec.summary(order, why),
          phrase: label,
          phraseLabel: "the order's label",
        },
        args.confirmation_token,
      );
      if (!outcome.confirmed) return outcome.result;

      let result: DecideResult;
      try {
        result = await forTenant(ctx, (db) => decide(db, orgId, userId, args.po_number, spec.decision, why));
      } catch (error) {
        return storageError(spec.tool, error, `Check ${label} with get_purchase_order before trying again.`);
      }
      if (result.status === "not_found") return toolError(`There is no ${label} in this company.`);
      // Someone else decided first, between the check and the update.
      if (result.status === "wrong_status") return toolError(`${label} is now ${result.current} (changed meanwhile), so nothing was done.`);
      await nudgeApproval(ctx, args.po_number, { startIfMissing: spec.decision === "approve" });
      return {
        content: [
          {
            type: "text",
            text: spec.decision === "approve" ? `${label} is now approved. It will be marked sent to the supplier in a moment.` : `${label} is now ${result.to}.`,
          },
        ],
        structuredContent: { po_number: args.po_number, status: result.to },
      };
    },
  );
}

export function registerDecidePurchaseOrder(server: McpServer): void {
  for (const spec of SPECS) register(server, spec);
}
