import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { tenantOf } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { createOrder, OrderRefused, type CreatedOrder } from "../sales/create-order";
import { storageError, toolError } from "./errors";
import { createdOrderSchema as outputSchema } from "../schemas/sales";
import { day, rowId } from "./inputs";
import { checkWriteLimit } from "./write-limit";
import { publishEvents } from "../events/publish";
import { tenantEnvelope } from "../tenant/names";

// Records a new order for one of the company's customers. The first tool in
// this server that writes.
//
// Validation happens in two places, each catching what it can:
// - the schema (before the tool runs): shapes, ranges, dates, no product twice;
// - the database transaction: the customer and products must exist in the
//   caller's company. Either way the model gets a message that says what to
//   fix, and nothing is saved.

// Today in UTC, as YYYY-MM-DD. Orders can't be dated in the future.
const todayUtc = () => new Date().toISOString().slice(0, 10);

// Also used by open_order_form, for the products the form starts with.
export const itemSchema = z.object({
  product_id: rowId("product_id").describe("From get_sales_summary (group_by product)."),
  quantity: z
    .number({ error: "quantity must be a whole number from 1 to 1000." })
    .int({ error: "quantity must be a whole number from 1 to 1000." })
    .min(1, { error: "quantity must be at least 1." })
    .max(1000, { error: "quantity can be at most 1000 per line. For more, check with the user first." }),
});

const inputSchema = z.object({
  customer_id: rowId("customer_id").describe("From get_sales_summary (group_by customer) or list_orders."),
  order_date: day("order_date")
    .refine((value) => value <= todayUtc(), { error: "order_date can't be in the future." })
    .refine((value) => value >= "2000-01-01", { error: "order_date must be 2000-01-01 or later." })
    .optional()
    .describe("The order's date, YYYY-MM-DD. Leave it out for today (UTC)."),
  items: z
    .array(itemSchema, { error: "items must be a list of { product_id, quantity }." })
    .min(1, { error: "items needs at least one product." })
    .max(20, { error: "items can have at most 20 products. Split a bigger order in two." })
    .refine((items) => new Set(items.map((item) => item.product_id)).size === items.length, {
      error: "Each product can appear only once in items. Add the quantities together instead.",
    })
    .describe("The products and how many of each. Prices are not given: each line is charged the product's current list price."),
});

const summary = (o: CreatedOrder) =>
  `Created ${o.order_no} (order ${o.order_id}) for ${o.customer} on ${o.order_date}, total $${o.total.toFixed(2)}:\n` +
  o.lines.map((l) => `- ${l.quantity} x ${l.product} at $${l.unit_price.toFixed(2)} = $${l.line_total.toFixed(2)}`).join("\n");

export function registerCreateOrder(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Save a new order for one of the user's company's customers: a customer_id, the products with quantities, " +
        "and optionally the order date (default today). Each line is charged the product's current list price in dollars; " +
        "prices can't be set here. Call it only when the user has given the customer, every product and every " +
        "quantity in the chat and confirmed them, because every call creates a new order. When the user wants to " +
        "place or enter an order any other way, or details are missing, use open_order_form instead: it shows a form " +
        "whose button calls this tool. If a call fails without a clear refusal, check list_orders before trying " +
        "again, so the order isn't created twice.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:write (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.write),
      // Writes (not read only), but only adds: it never changes or removes
      // anything that exists (not destructive). Calling it twice makes two
      // orders (not idempotent). It touches only this company's database
      // (not open world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_id, order_date, items }, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "create_order");
      if (limited) return limited;

      // Any member of the company may record orders; the company comes from
      // the token, never from the arguments.
      const { orgId } = tenantOf(ctx);

      // Who made it, kept on the order's events (step 15).
      const actor = tenantEnvelope(ctx);

      let created: CreatedOrder;
      try {
        created = await forTenant(ctx, (db) => createOrder(db, orgId, { customer_id, order_date: order_date ?? todayUtc(), items }, actor));
      } catch (error) {
        if (error instanceof OrderRefused) return toolError(error.message);
        // The order may or may not have been saved (a connection that drops
        // during COMMIT can't tell us), so a blind retry could duplicate it.
        return storageError(
          "create_order",
          error,
          "First call list_orders for this customer to see whether the order was saved; only if it is not there, try once more.",
        );
      }

      // Committed: now tell the events queue (step 15). Never fails the
      // call; a lost message is re-sent by the sweeper.
      await publishEvents(actor);

      return {
        content: [{ type: "text", text: summary(created) }],
        structuredContent: created,
      };
    },
  );
}
