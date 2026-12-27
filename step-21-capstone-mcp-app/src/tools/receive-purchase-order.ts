import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { nudgeApproval } from "../approval/client";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { receive, type ReceiveResult } from "../inventory/purchase-orders";
import { poLabel } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { storageError, toolError } from "./errors";
import { poNumber } from "./inventory-inputs";
import { checkWriteLimit } from "./write-limit";

// Staff record a delivery: every line of the order goes into stock as a
// receipt, and the order is marked received. Receiving twice changes nothing,
// so a retried call is safe. A short or damaged delivery is received, then
// corrected with record_stock_movement (adjustment).

const inputSchema = z.object({ po_number: poNumber });
const outputSchema = z.object({
  po_number: z.number().int(),
  units_received: z.number().int(),
  already_received: z.boolean().describe("True when the order had been received before; nothing new was recorded."),
});

export function registerReceivePurchaseOrder(server: McpServer): void {
  server.registerTool(
    "receive_purchase_order",
    {
      title: "Receive a purchase order",
      description:
        "Record that an approved purchase order's delivery arrived in the signed-in user's company: every line is added " +
        "to stock and the order is marked received. Safe to retry: receiving twice records nothing more. If fewer or " +
        "damaged units arrived, receive it, then correct the difference with record_stock_movement (adjustment).",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.write),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_number }, ctx) => {
      const limited = await checkWriteLimit(ctx, "receive_purchase_order");
      if (limited) return limited;
      const { orgId, userId } = tenantOf(ctx);
      let result: ReceiveResult;
      try {
        result = await forTenant(ctx, (db) => receive(db, orgId, userId, po_number));
      } catch (error) {
        return storageError("receive_purchase_order", error);
      }
      const label = poLabel(po_number);
      switch (result.status) {
        case "not_found":
          return toolError(`There is no ${label} in this company. Check the number with list_purchase_orders.`);
        case "wrong_status":
          return toolError(
            result.current === "submitted"
              ? `${label} hasn't been approved yet, so it can't be received. A manager must approve it first.`
              : `${label} is ${result.current}, so it can't be received.`,
          );
        case "received":
          // Lets the order's approval run end now instead of at its date.
          if (!result.already) await nudgeApproval(ctx, po_number);
          return {
            content: [
              {
                type: "text",
                text: result.already
                  ? `${label} was already received (${result.units} units). Nothing new was recorded.`
                  : `Received ${label}: ${result.units} units added to stock.`,
              },
            ],
            structuredContent: { po_number, units_received: result.units, already_received: result.already },
          };
      }
    },
  );
}
