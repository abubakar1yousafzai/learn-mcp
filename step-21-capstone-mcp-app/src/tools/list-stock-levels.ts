import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { listStockLevels, type StockPage } from "../inventory/products";
import { stockLevelSchema } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { storageError } from "./errors";
import { pageSize, sku } from "./inventory-inputs";

// Stock on hand, one page at a time, in SKU order. Instruction 5 gives it the
// stock table widget; the text answer works in every client.

const inputSchema = z.object({
  low_only: z.boolean().default(false).describe("True for only the products at or below their reorder point (\"what's running low?\")."),
  include_inactive: z.boolean().default(false).describe("True to include products no longer stocked."),
  after_sku: sku("after_sku")
    .optional()
    .describe("For the next page: next_after_sku from the previous page, with the same filters. Leave it out for the first page."),
  limit: pageSize(20),
});

const outputSchema = z.object({
  levels: z.array(stockLevelSchema),
  next_after_sku: z.string().nullable().describe("Pass as after_sku for the next page; null on the last page."),
});

export function registerListStockLevels(server: McpServer): void {
  server.registerTool(
    "list_stock_levels",
    {
      title: "List stock levels",
      description:
        "List stock on hand in the signed-in user's company, in product-code order, with each product's reorder point " +
        "and whether it is low. Use low_only for \"what's running low?\" or \"what should we reorder?\". Paginated: if " +
        "next_after_sku is not null, there are more. Unit costs are in cents in the company's currency. To find one " +
        "product from a description, use find_products.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ low_only, include_inactive, after_sku, limit }, ctx) => {
      const { orgId } = tenantOf(ctx);
      let page: StockPage;
      try {
        page = await forTenant(
          ctx,
          (db) => listStockLevels(db, orgId, { lowOnly: low_only, includeInactive: include_inactive, after: after_sku ?? null, limit }),
          { snapshot: true },
        );
      } catch (error) {
        return storageError("list_stock_levels", error);
      }

      const lines = page.levels.map(
        (l) => `- ${l.sku} ${l.name}: ${l.on_hand} ${l.unit} (reorder at ${l.reorder_point})${l.low ? " LOW" : ""}`,
      );
      const head =
        page.levels.length === 0
          ? low_only
            ? "Nothing is low: every product is above its reorder point."
            : "No products yet. A manager can add them with upsert_product."
          : `${page.levels.length} product(s)${low_only ? " at or below their reorder point" : ""}:`;
      const more = page.next_after ? `\nMore on the next page (after_sku ${page.next_after}).` : "";
      return {
        content: [{ type: "text", text: [head, ...lines].join("\n") + more }],
        structuredContent: { levels: page.levels, next_after_sku: page.next_after },
      };
    },
  );
}
