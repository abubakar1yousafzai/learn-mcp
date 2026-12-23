import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { draftNames, type DraftNames } from "../sales/draft-lookup";
import { DRAFT_MAX_QUANTITY, draftResultSchema as outputSchema } from "../schemas/draft";
import type { AddResult } from "../state/user-state";
import { userStateFor } from "../state/user-state-client";
import { tenantOf } from "../tenant/context";
import { draftText } from "./draft-text";
import { stateError, storageError, toolError } from "./errors";
import { rowId } from "./inputs";
import { checkWriteLimit } from "./write-limit";

// Adds a product to the user's draft order, kept in their UserState Durable
// Object, so an order can be built over several messages (or chats, or
// clients) and saved once with submit_draft.

const inputSchema = z.object({
  product_id: rowId("product_id").describe("From get_sales_summary (group_by product) or find_products."),
  quantity: z
    .number({ error: `quantity must be a whole number from 1 to ${DRAFT_MAX_QUANTITY}.` })
    .int({ error: `quantity must be a whole number from 1 to ${DRAFT_MAX_QUANTITY}.` })
    .min(1, { error: "quantity must be at least 1." })
    .max(DRAFT_MAX_QUANTITY, { error: `quantity can be at most ${DRAFT_MAX_QUANTITY} per line.` })
    .describe("How many to add. Added to any quantity of this product already in the draft."),
  customer_id: rowId("customer_id")
    .optional()
    .describe("Sets (or changes) the draft's customer. From get_sales_summary (group_by customer) or list_orders."),
});

export function registerAddToDraft(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Add a product and quantity to the user's draft order, and optionally set its customer. Use it when the user " +
        "builds an order step by step or over several messages; nothing is saved as an order until submit_draft. " +
        "Adding a product already in the draft adds to its quantity, so call it once per addition the user asked for.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:write (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.write),
      // Changes only the user's own draft, and only adds to it (not
      // destructive). Twice adds twice (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ product_id, quantity, customer_id }, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "add_to_draft");
      if (limited) return limited;

      const { orgId } = tenantOf(ctx);

      // The ids must be this company's: checked in Neon before the draft changes.
      let names: DraftNames;
      try {
        names = await forTenant(ctx, (db) => draftNames(db, orgId, { product_id, ...(customer_id === undefined ? {} : { customer_id }) }));
      } catch (error) {
        return storageError("add_to_draft", error);
      }
      if (names.product === null) {
        return toolError(`product_id ${product_id} was not found in your company. Look it up with find_products or get_sales_summary (group_by product). The draft did not change.`);
      }
      if (customer_id !== undefined && names.customer === null) {
        return toolError(`customer_id ${customer_id} was not found in your company. Look it up with get_sales_summary (group_by customer). The draft did not change.`);
      }

      const { stub, owner } = userStateFor(ctx);
      let result: AddResult;
      try {
        result = await stub.addItem(owner, {
          product: { id: product_id, name: names.product },
          quantity,
          ...(customer_id === undefined || names.customer === null ? {} : { customer: { id: customer_id, name: names.customer } }),
        });
      } catch (error) {
        return stateError("add_to_draft", error);
      }
      if (!result.ok) return toolError(result.reason);
      return { content: [{ type: "text", text: draftText(result.draft) }], structuredContent: { draft: result.draft } };
    },
  );
}
