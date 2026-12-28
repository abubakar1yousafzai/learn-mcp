import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { embed } from "../ai/embed";
import { toPgVector } from "../ai/vectors";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { mergeProducts, productCandidates, thresholdFor } from "../inventory/search";
import { productHitSchema } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { embeddingError, storageError } from "./errors";
import { line } from "./inventory-inputs";

// Finds products by code, words or meaning ("something waterproof for
// outdoor stock"). It cites each product by SKU, or says nothing matched:
// it never offers the nearest product when nothing is close enough.

const inputSchema = z.object({
  looking_for: line("looking_for", 200).describe(
    "What the user wants, in their own words or as a product code: \"GLV-100\", \"48mm tape\", \"something to keep vaccines cold\".",
  ),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 10." })
    .int({ error: "limit must be a whole number from 1 to 10." })
    .min(1, { error: "limit must be at least 1." })
    .max(10, { error: "limit can be at most 10." })
    .default(5)
    .describe("At most this many products, 1 to 10. Default 5."),
});

const outputSchema = z.object({
  abstained: z.boolean().describe("True when nothing in the catalog matched closely enough. Say so; don't guess a product."),
  products: z.array(productHitSchema),
});

export function registerFindProducts(server: McpServer): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Find products in the signed-in user's company catalog by product code, by words in the name, or by meaning " +
        "(\"something waterproof\", \"gloves for food handling\"). Use it to turn what the user said into a SKU before " +
        "recording stock or ordering. Each result has its SKU, stock on hand and how it matched. If abstained is true, " +
        "nothing matched: tell the user, and do not offer a product that wasn't returned. A text answer, no screen: for " +
        "the stock table of every product or of what is low use list_stock_levels, and to order use open_reorder_form.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ looking_for, limit }, ctx) => {
      const { orgId } = tenantOf(ctx);
      let model: string;
      let vector: string;
      try {
        const embedded = await embed([looking_for]);
        model = embedded.model;
        vector = toPgVector(embedded.vectors[0]!);
      } catch (error) {
        return embeddingError("find_products", error);
      }

      let ranked;
      try {
        const candidates = await forTenant(ctx, (db) => productCandidates(db, orgId, looking_for, vector, model));
        ranked = mergeProducts(candidates, thresholdFor(model, "products"), limit);
      } catch (error) {
        return storageError("find_products", error);
      }

      const products = ranked.map((p) => ({
        sku: p.sku,
        name: p.name,
        description: p.description,
        unit: p.unit,
        on_hand: p.on_hand,
        low: p.on_hand <= p.reorder_point,
        matched_by: p.matched_by,
        similarity: p.similarity === null ? null : Math.round(p.similarity * 1000) / 1000,
      }));
      if (products.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "Nothing in this company's catalog matches that. Tell the user no product was found; don't suggest one that wasn't returned.",
            },
          ],
          structuredContent: { abstained: true, products: [] },
        };
      }
      const lines = products.map((p) => `- ${p.sku} ${p.name}: ${p.on_hand} ${p.unit} on hand${p.low ? " (low)" : ""}`);
      return {
        content: [{ type: "text", text: `Found ${products.length} product(s):\n${lines.join("\n")}` }],
        structuredContent: { abstained: false, products },
      };
    },
  );
}
