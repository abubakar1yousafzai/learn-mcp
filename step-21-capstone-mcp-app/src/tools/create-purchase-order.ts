import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { startApproval } from "../approval/client";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { type CreateResult, createPurchaseOrder } from "../inventory/purchase-orders";
import { poLabel } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { storageError, toolError } from "./errors";
import { day } from "./inputs";
import { note, sku, supplierId, units } from "./inventory-inputs";
import { checkWriteLimit } from "./write-limit";

// Anyone in the company may submit a purchase order; a manager approves it
// (approve_purchase_order). Submitting spends nothing, so it needs no
// confirmation: the money is committed only at approval, which does ask.
// Instruction 6 adds a draft (built line by line over a conversation) and
// the approval Workflow.

const inputSchema = z.object({
  supplier_id: supplierId.describe("The supplier to order from, from list_suppliers."),
  lines: z
    .array(
      z.object({
        sku: sku().describe("The product's code."),
        quantity: units("quantity").describe("Units to order. The product's reorder_quantity is a good default."),
      }),
      { error: "lines must be a list of { sku, quantity }." },
    )
    .min(1, { error: "A purchase order needs at least one line." })
    .max(50, { error: "A purchase order can have at most 50 lines; split a bigger one." })
    .refine((lines) => new Set(lines.map((l) => l.sku)).size === lines.length, {
      error: "Each product may appear once; add the quantities together instead.",
    }),
  expected_date: day("expected_date")
    .optional()
    .describe("YYYY-MM-DD the delivery is expected. Leave it out to use the supplier's lead time from today."),
  note: note("note").optional().describe("A note for the manager or supplier. Optional."),
});

const outputSchema = z.object({
  po_number: z.number().int(),
  status: z.literal("submitted"),
});

export function registerCreatePurchaseOrder(server: McpServer): void {
  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Submit a purchase order to one supplier in the signed-in user's company, with one line per product. Call it " +
        "only when the user has given every quantity, or agreed to the ones you proposed; for \"order more X\" or " +
        "\"reorder\" without numbers, use open_reorder_form, or ask how many. Never choose a quantity yourself. It waits " +
        "for a manager's approval (approve_purchase_order) and is not sent before. Unit costs are taken from each " +
        "product. Get supplier_id from list_suppliers and SKUs from find_products or list_stock_levels (low_only for " +
        "what to reorder). Each call makes a NEW order: if the call failed, check list_purchase_orders before retrying.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.write),
      // Each call makes another order, so it is not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ supplier_id, lines, expected_date, note: text }, ctx) => {
      const limited = await checkWriteLimit(ctx, "create_purchase_order");
      if (limited) return limited;
      const { orgId, userId } = tenantOf(ctx);
      let result: CreateResult;
      try {
        result = await forTenant(ctx, (db) =>
          createPurchaseOrder(db, orgId, userId, { supplierId: supplier_id, lines, note: text ?? null, expectedDate: expected_date ?? null }),
        );
      } catch (error) {
        return storageError("create_purchase_order", error, "Check list_purchase_orders (show=waiting) first: if it isn't there, try once more.");
      }
      switch (result.status) {
        case "unknown_supplier":
          return toolError(`There is no supplier ${supplier_id} in this company. Find the right one with list_suppliers.`);
        case "unknown_skus":
          return toolError(`No product with code ${result.skus.join(", ")} in this company. Find the right codes with find_products.`);
        case "inactive_skus":
          return toolError(`${result.skus.join(", ")} ${result.skus.length === 1 ? "is" : "are"} no longer stocked and can't be ordered.`);
        case "created":
          // The order is saved; its approval run watches it from here.
          await startApproval(ctx, result.po_number);
          return {
            content: [
              {
                type: "text",
                text: `Submitted ${poLabel(result.po_number)} with ${lines.length} line(s). It waits for a manager's approval.`,
              },
            ],
            structuredContent: { po_number: result.po_number, status: "submitted" as const },
          };
      }
    },
  );
}
