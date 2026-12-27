import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { embed } from "../ai/embed";
import { toPgVector } from "../ai/vectors";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { catalogText, stockLevelsForSkus, SupplierNotFound, upsertProduct } from "../inventory/products";
import { stockLevelSchema } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { embeddingError, forbidden, storageError, toolError } from "./errors";
import { line, sku, supplierId, units } from "./inventory-inputs";
import { checkWriteLimit } from "./write-limit";

// Managers add a product to the catalog, or change one by its SKU. The name
// and description are embedded (bge-m3) so find_products can find it by
// meaning; the embedding is made before the database transaction opens.
// Never deleted: set active false instead, so old orders keep their product.

const inputSchema = z.object({
  sku: sku().describe("The product's code, in capitals: letters, digits and dashes, e.g. GLV-100. An existing code updates that product."),
  name: line("name", 120),
  description: line("description", 500)
    .optional()
    .describe("What it is and what it's for, in a sentence. It is what search by meaning reads, so be specific."),
  unit: z
    .string({ error: "unit must be a short word like each, box or roll." })
    .max(16, { error: "unit can be at most 16 characters." })
    .regex(/^[a-z]{1,16}$/, { error: "unit must be one lower-case word like each, box or roll." })
    .optional()
    .describe("How it is counted: each, box, roll, pack. Default each."),
  unit_cost_cents: units("unit_cost_cents", 0).describe("Cost of one unit from the supplier, in cents of the company's currency."),
  reorder_point: units("reorder_point", 0).optional().describe("At or below this many on hand, the product is low."),
  reorder_quantity: units("reorder_quantity").optional().describe("How many to order when it is low."),
  supplier_id: supplierId.nullable().optional().describe("The preferred supplier, from list_suppliers; null to clear it."),
  active: z.boolean().optional().describe("False when the product is no longer stocked."),
});

const outputSchema = z.object({ created: z.boolean(), product: stockLevelSchema });

export function registerUpsertProduct(server: McpServer): void {
  server.registerTool(
    "upsert_product",
    {
      title: "Add or change a product",
      description:
        "Add a product to the signed-in user's company catalog, or change the one with this SKU. Fields left out keep " +
        "their current value, except name, description and unit_cost_cents, which are always set. To stop stocking a " +
        "product, set active to false (products are never deleted). Managers only: for staff it returns a permission " +
        "error, so do not retry it.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.admin),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit(ctx, "upsert_product");
      if (limited) return limited;
      const { orgId, userId, role } = tenantOf(ctx);
      if (role !== "manager") return forbidden("add or change products");

      let vector: string;
      let model: string;
      try {
        const embedded = await embed([catalogText(input)]);
        vector = toPgVector(embedded.vectors[0]!);
        model = embedded.model;
      } catch (error) {
        return embeddingError("upsert_product", error);
      }

      let saved: { created: boolean; level: z.infer<typeof stockLevelSchema> };
      try {
        saved = await forTenant(ctx, async (db) => {
          const { created } = await upsertProduct(db, orgId, userId, input, { vector, model });
          const [level] = await stockLevelsForSkus(db, orgId, [input.sku]);
          return { created, level: level! };
        });
      } catch (error) {
        if (error instanceof SupplierNotFound) {
          return toolError(`There is no supplier ${input.supplier_id} in this company. Find the right one with list_suppliers.`);
        }
        return storageError("upsert_product", error);
      }
      return {
        content: [{ type: "text", text: `${saved.created ? "Added" : "Updated"} ${saved.level.sku} ${saved.level.name}; ${saved.level.on_hand} on hand.` }],
        structuredContent: { created: saved.created, product: saved.level },
      };
    },
  );
}
