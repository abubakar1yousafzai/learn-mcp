import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { companyCurrency } from "../inventory/dashboard";
import { listStockLevels } from "../inventory/products";
import { listStockLevelsOutputSchema as outputSchema, type StockLevelsResult } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { STOCK_TABLE_URI } from "../widgets/resources";
import { storageError } from "./errors";
import { pageSize, sku } from "./inventory-inputs";

// Stock on hand, one page at a time, in SKU order, shown in the stock table
// widget. A host without widgets shows the text answer, which lists the same
// rows.

const inputSchema = z.object({
  low_only: z.boolean().default(false).describe("True for only the products at or below their reorder point (\"what's running low?\")."),
  include_inactive: z.boolean().default(false).describe("True to include products no longer stocked."),
  after_sku: sku("after_sku")
    .optional()
    .describe("For the next page: next_after_sku from the previous page, with the same filters. Leave it out for the first page."),
  limit: pageSize(20),
});

export function registerListStockLevels(server: McpServer): void {
  registerAppTool(
    server,
    "list_stock_levels",
    {
      title: "List stock levels",
      description:
        "Show the STOCK TABLE: every product of the signed-in user's company with its stock on hand, reorder point, " +
        "supplier and whether it is low, one row each, sortable. Use it when the user wants to see or look up stock: " +
        "\"what's in stock?\", \"how many gloves do we have?\", \"what's running low?\" (low_only). Paginated: if " +
        "next_after_sku is not null, there are more. Not for ordering (use open_reorder_form), for headline numbers " +
        "(use show_inventory_dashboard), or for one product from a description (use find_products).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async ({ low_only, include_inactive, after_sku, limit }, ctx) => {
      const { orgId } = tenantOf(ctx);
      let result: StockLevelsResult;
      try {
        result = await forTenant(
          ctx,
          async (db) => {
            const page = await listStockLevels(db, orgId, { lowOnly: low_only, includeInactive: include_inactive, after: after_sku ?? null, limit });
            return { currency: await companyCurrency(db, orgId), levels: page.levels, next_after_sku: page.next_after };
          },
          { snapshot: true },
        );
      } catch (error) {
        return storageError("list_stock_levels", error);
      }

      const lines = result.levels.map(
        (l) => `- ${l.sku} ${l.name}: ${l.on_hand} ${l.unit} (reorder at ${l.reorder_point})${l.low ? " LOW" : ""}`,
      );
      const head =
        result.levels.length === 0
          ? low_only
            ? "Nothing is low: every product is above its reorder point."
            : "No products yet. A manager can add them with upsert_product."
          : `${result.levels.length} product(s)${low_only ? " at or below their reorder point" : ""}:`;
      const more = result.next_after_sku ? `\nMore on the next page (after_sku ${result.next_after_sku}).` : "";
      return { content: [{ type: "text", text: [head, ...lines].join("\n") + more }], structuredContent: result };
    },
  ).update({
    // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
    // Set through update() because registerAppTool's config type doesn't
    // list scopeChallenge yet; the SDK reads it the same way.
    scopeChallenge: requireScopes(SCOPES.read),
  });
}
