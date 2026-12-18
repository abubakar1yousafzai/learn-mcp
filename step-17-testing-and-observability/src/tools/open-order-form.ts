import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantOf } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { loadOrderForm } from "../sales/choices";
import { ORDER_FORM_CHOICES, type OrderForm, orderFormOutputSchema as outputSchema } from "../schemas/sales";
import { ORDER_FORM_URI } from "../widgets/resources";
import { itemSchema } from "./create-order";
import { storageError } from "./errors";
import { rowId } from "./inputs";

// Opens the OrderForm widget: the company's customers and products to pick
// from, and the starting values the model already knows from the chat. It
// writes nothing. The order is created only when the user presses "Create
// order" in the form, which calls create_order through the host
// (app.callServerTool), so the user's click is the confirmation.

const inputSchema = z.object({
  customer_id: rowId("customer_id")
    .optional()
    .describe("Start with this customer chosen, if the user named one. Ids come from get_sales_summary or list_orders."),
  items: z
    .array(itemSchema, { error: "items must be a list of { product_id, quantity }." })
    .max(20, { error: "items can have at most 20 products." })
    .optional()
    .describe("Start with these products and quantities, if the user named them. The user can change everything."),
});

const money = (value: number) => `$${value.toFixed(2)}`;

// The text answer, for a chat that shows no widget: the same choices, so the
// model can still help the user and call create_order itself.
function summary(form: OrderForm): string {
  const customers = form.customers.map((c) => `- customer ${c.id}: ${c.name} (${c.city})`).join("\n");
  const products = form.products.map((p) => `- product ${p.id}: ${p.name}, ${p.category}, ${money(p.list_price)}`).join("\n");
  return (
    `Order form opened with ${form.customers.length} customer(s) and ${form.products.length} product(s)` +
    (form.more_customers || form.more_products ? ` (only the first ${ORDER_FORM_CHOICES} of each are listed)` : "") +
    ". Nothing is saved until the user presses Create order in the form. If no form is shown, confirm the " +
    "customer, products and quantities with the user, then call create_order.\n" +
    `Customers:\n${customers || "- none"}\nProducts:\n${products || "- none"}`
  );
}

export function registerOpenOrderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Show an order-entry FORM where the user picks one of their company's customers, adds products and " +
        "quantities, sees the total at list prices in dollars, and saves the order with a button. Use it whenever the user " +
        "wants to place, enter, add, start or record a new order: 'I want to place an order', 'new order for Acme', " +
        "'open the order form'. Pass customer_id and items for anything the user already named, so the form starts " +
        "filled in, and let the user check and finish it. This tool saves nothing; the form's button calls " +
        "create_order. Not for looking at existing orders (use list_orders).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: ORDER_FORM_URI } },
    },
    async ({ customer_id, items }, ctx) => {
      // The company always comes from the token, never from the arguments.
      const { orgId } = tenantOf(ctx);
      let form: OrderForm;
      try {
        form = await forTenant(ctx, (db) => loadOrderForm(db, orgId, { customer_id, items }));
      } catch (error) {
        return storageError("open_order_form", error);
      }
      return { content: [{ type: "text", text: summary(form) }], structuredContent: form };
    },
  ).update({
    // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
    // Set through update() because registerAppTool's config type doesn't
    // list scopeChallenge yet; the SDK reads it the same way.
    scopeChallenge: requireScopes(SCOPES.read),
  });
}
