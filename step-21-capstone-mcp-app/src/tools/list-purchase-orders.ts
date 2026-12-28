import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { listPurchaseOrders, PO_FILTERS } from "../inventory/purchase-orders";
import { companyCurrency } from "../inventory/dashboard";
import { currencyNote, money, poLabel, type PoSummary, poSummarySchema } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { storageError } from "./errors";
import { pageSize, poNumber } from "./inventory-inputs";

const inputSchema = z.object({
  show: z
    .enum(PO_FILTERS, { error: `show must be one of ${PO_FILTERS.join(", ")}.` })
    .default("open")
    .describe(
      "open: not finished yet (default). late: approved or sent and past the expected date. waiting: waiting for a " +
        "manager's approval. finished: received, rejected or cancelled. all: everything.",
    ),
  before_po_number: poNumber.optional().describe("For the next page: next_before_po_number from the previous page."),
  limit: pageSize(20),
});

const outputSchema = z.object({
  orders: z.array(poSummarySchema),
  next_before_po_number: z.number().int().nullable().describe("Pass as before_po_number for the next page; null on the last page."),
});

export function registerListPurchaseOrders(server: McpServer): void {
  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List the signed-in user's company purchase orders, newest first, with status, supplier, total (cents, company " +
        "currency) and expected date. Use show=waiting for orders a manager must approve, show=late for deliveries that " +
        "are overdue. A text list, no screen: for one order use get_purchase_order (the purchase-order card), and for what " +
        "is late or waiting at a glance show_inventory_dashboard. Paginated.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ show, before_po_number, limit }, ctx) => {
      const { orgId } = tenantOf(ctx);
      let page: { orders: PoSummary[]; next_before: number | null };
      let currency: string | null;
      try {
        ({ page, currency } = await forTenant(
          ctx,
          async (db) => ({
            page: await listPurchaseOrders(db, orgId, { filter: show, before: before_po_number ?? null, limit }),
            currency: await companyCurrency(db, orgId),
          }),
          { snapshot: true },
        ));
      } catch (error) {
        return storageError("list_purchase_orders", error);
      }
      const lines = page.orders.map(
        (o) =>
          `- ${poLabel(o.po_number)} ${o.status}${o.late ? " (late)" : ""}, ${o.supplier}, ${money(o.total_cents)}` +
          (o.expected_date ? `, expected ${o.expected_date}` : ""),
      );
      const head = page.orders.length === 0 ? `No ${show === "all" ? "" : `${show} `}purchase orders.` : `${page.orders.length} purchase order(s):`;
      return {
        content: [{ type: "text", text: [head, ...lines].join("\n") + (page.next_before ? "\nMore on the next page." : "") + (lines.length ? `\n${currencyNote(currency)}` : "") }],
        structuredContent: { orders: page.orders, next_before_po_number: page.next_before },
      };
    },
  );
}
