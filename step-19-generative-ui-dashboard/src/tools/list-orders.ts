import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import type { McpServer } from "@modelcontextprotocol/server";
import { authSecret } from "../secrets";
import { z } from "zod";
import { listOrdersOutputSchema as outputSchema } from "../schemas/orders";
import { ORDERS_TABLE_URI } from "../widgets/resources";
import { tenantOf } from "../tenant/context";
import { forTenant } from "../db/tenant";
import {
  decodeCursor,
  encodeCursor,
  LIST_ORDERS_SQL,
  sameFilters,
  type OrderFilters,
  type OrderRow,
} from "../sales/orders";
import { storageError, toolError } from "./errors";
import { count, dateRangeError, day, rowId } from "./inputs";

// Pages through the company's orders, newest first. A page is at most 50
// orders of eight small fields each, so even a full page stays a few
// kilobytes; for totals over many orders, get_sales_summary is the tool.

const inputSchema = z.object({
  from: day("from").optional().describe("First order date to include, YYYY-MM-DD. Leave it out to start from the first order."),
  to: day("to").optional().describe("Last order date to include, YYYY-MM-DD. Leave it out to go up to the latest order."),
  customer_id: rowId("customer_id")
    .optional()
    .describe("Only this customer's orders. Ids come from list_orders or get_sales_summary (group_by customer)."),
  product_id: rowId("product_id")
    .optional()
    .describe("Only orders that include this product. Ids come from get_sales_summary (group_by product)."),
  limit: count("limit", 1, 50, 20).describe("Orders per page, 1 to 50. Default 20."),
  cursor: z
    .string({ error: "cursor must be the next_cursor text from the previous page, unchanged." })
    .min(1, { error: "cursor must be the next_cursor text from the previous page, unchanged." })
    .max(500, { error: "cursor must be the next_cursor text from the previous page, unchanged." })
    // Step 16: the shape every cursor this tool makes has (base64url, a dot,
    // base64url), checked before the signature is.
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, { error: "cursor must be the next_cursor text from the previous page, unchanged." })
    .optional()
    .describe("For the next page: next_cursor from the previous page, with the same filters. Leave it out for the first page."),
});

// One line per order: enough for the model to answer, without repeating
// every field the structured content already has.
const line = (o: OrderRow) =>
  `- ${o.order_no} (order ${o.order_id}) ${o.order_date}, ${o.customer} (customer ${o.customer_id}): ` +
  `${o.items} line(s), ${o.units} unit(s), $${o.total.toFixed(2)}`;

// registerAppTool is the standard MCP Apps helper: it registers the tool as
// usual and adds _meta.ui.resourceUri, which tells a host that renders MCP
// Apps (Claude, ChatGPT) to show the OrdersTable widget with each result. A
// host that doesn't ignores it and shows the text, so the tool still answers
// everywhere.
export function registerListOrders(server: McpServer): void {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show the user's company's individual orders in an orders TABLE the user can sort and page through: each " +
        "order's number, date, customer, lines, units and total in dollars, newest first, optionally filtered by " +
        "date range, customer or product. Use it when the user wants to see, list, find or check orders themselves: " +
        "'show me last week's orders', 'orders from Acme', 'which orders included the tape?', 'did my order save?'. " +
        "Not for totals, trends or rankings (use get_sales_summary, which shows a chart), not for how the business did " +
        "or several views at once (use show_dashboard), and not for placing an " +
        "order (use open_order_form), and not for 'what's new?' or 'anything since this morning?' (use " +
        "list_recent_events, which tracks what happened since). If next_cursor is not null there are more: the table has a Load more button, " +
        "so call again with the same filters and cursor only if the user asks for more in the chat.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: ORDERS_TABLE_URI } },
    },
    async ({ from, to, customer_id, product_id, limit, cursor }, ctx) => {
      const { orgId, userId } = tenantOf(ctx);
      const owner = { orgId, userId };
      const rangeError = dateRangeError(from, to);
      if (rangeError) return toolError(rangeError);

      const filters: OrderFilters = {
        from: from ?? null,
        to: to ?? null,
        customer_id: customer_id ?? null,
        product_id: product_id ?? null,
      };

      let after: { date: string; id: number } | null = null;
      if (cursor) {
        const decoded = await decodeCursor(cursor, owner, authSecret());
        if (!decoded) {
          return toolError(
            "cursor is not one this tool made for you. Pass next_cursor exactly as returned, or leave cursor out to start again.",
          );
        }
        if (!sameFilters(decoded.filters, filters)) {
          return toolError(
            "This cursor belongs to a list with different filters. Use the same from, to, customer_id and product_id " +
              "as the call that returned it, or leave cursor out to start a new list.",
          );
        }
        after = decoded.after;
      }

      let rows: OrderRow[];
      try {
        // The company always comes from the token, never from the arguments
        // or the cursor. One row more than the page, to learn if there is more.
        const params = [orgId, filters.from, filters.to, filters.customer_id, filters.product_id, after?.date ?? null, after?.id ?? null, limit + 1];
        rows = (await forTenant(ctx, (db) => db.query<OrderRow>(LIST_ORDERS_SQL, params))).rows;
      } catch (error) {
        return storageError("list_orders", error);
      }

      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const next_cursor =
        rows.length > limit && last
          ? await encodeCursor({ after: { date: last.order_date, id: last.order_id }, filters }, owner, authSecret())
          : null;

      const text =
        page.length === 0
          ? cursor
            ? "No more orders: the previous page was the last."
            : "No orders match. Check the dates and ids, or leave filters out. An unknown customer or product id also gives no orders."
          : `${page.length} order(s), newest first${next_cursor ? "; more after these (use next_cursor)" : "; that is all of them"}:\n` +
            page.map(line).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { orders: page, next_cursor },
      };
    },
  ).update({
    // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
    // Set through update() because registerAppTool's config type doesn't
    // list scopeChallenge yet; the SDK reads it the same way.
    scopeChallenge: requireScopes(SCOPES.read),
  });
}
