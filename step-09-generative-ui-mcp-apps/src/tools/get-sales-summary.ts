import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantOf } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { GROUP_BY, GROUP_SQL, TOTALS_SQL, type SummaryRow, type Totals } from "../sales/summary";
import { storageError, toolError } from "./errors";
import { count, dateRangeError, day } from "./inputs";

// Totals by month, product or customer. However many orders there are, the
// answer is at most 36 groups plus one "everything else" line and the
// period's totals, so it always fits in the model's context.

const inputSchema = z.object({
  group_by: z
    .enum(GROUP_BY, { error: "group_by must be month, product or customer." })
    .describe("month: a trend over time. product or customer: a ranking by revenue."),
  from: day("from").optional().describe("First day to include, YYYY-MM-DD. Leave it out to start from the first order."),
  to: day("to").optional().describe("Last day to include, YYYY-MM-DD. Leave it out to go up to the latest order."),
  limit: count("limit", 1, 36, 12).describe(
    "How many groups, 1 to 36. Default 12. For month, the latest months; for product or customer, the top ones by revenue.",
  ),
});

const totalsSchema = z.object({
  orders: z.number(),
  units: z.number(),
  revenue: z.number().describe("Dollars."),
});

const outputSchema = z.object({
  group_by: z.enum(GROUP_BY),
  from: z.string().nullable(),
  to: z.string().nullable(),
  rows: z.array(
    z.object({
      group: z.string().describe("The month (YYYY-MM), product name or customer name."),
      id: z.number().nullable().describe("product_id or customer_id, for list_orders and create_order; null for months."),
      orders: z.number(),
      units: z.number(),
      revenue: z.number().describe("Dollars."),
    }),
  ),
  // What the rows leave out, so a top-N answer never passes for the whole.
  // Orders aren't given: one order can include several products, so order
  // counts don't add up across groups the way units and revenue do.
  others: z
    .object({ groups: z.number(), units: z.number(), revenue: z.number() })
    .nullable()
    .describe("Groups beyond the limit, added together; null when every group is shown."),
  totals: totalsSchema.describe("The whole period, every group included."),
});

const money = (value: number) => `$${value.toFixed(2)}`;

export function registerGetSalesSummary(server: McpServer): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Totals of the user's company's sales (orders, units and revenue in dollars) grouped by month, product or " +
        "customer, optionally for a date range, plus the period's overall totals. Use group_by month for trends, and " +
        "product or customer for rankings; product and customer rows include the id that list_orders and " +
        "create_order take. When there are more groups than the limit, the rest are added up in others.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ group_by, from, to, limit }, ctx) => {
      const { orgId } = tenantOf(ctx);
      const rangeError = dateRangeError(from, to);
      if (rangeError) return toolError(rangeError);

      // The company always comes from the token, never from the arguments.
      const scope = [orgId, from ?? null, to ?? null];
      let rows: SummaryRow[];
      let totals: Totals;
      try {
        // Both queries on one connection, one after the other.
        [rows, totals] = await forTenant(ctx, async (db) => {
          const groups = await db.query<SummaryRow>(GROUP_SQL[group_by], [...scope, limit]);
          const sums = await db.query<Totals>(TOTALS_SQL[group_by], scope);
          return [groups.rows, sums.rows[0] ?? { orders: 0, units: 0, revenue: 0, groups: 0 }] as const;
        });
      } catch (error) {
        return storageError("get_sales_summary", error);
      }

      const hidden = totals.groups - rows.length;
      const cents = (value: number) => Math.round(value * 100);
      const others =
        hidden > 0
          ? {
              groups: hidden,
              units: totals.units - rows.reduce((sum, row) => sum + row.units, 0),
              // In cents, so the leftover isn't off by a floating-point crumb.
              revenue: (cents(totals.revenue) - rows.reduce((sum, row) => sum + cents(row.revenue), 0)) / 100,
            }
          : null;

      const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
      const label = (row: SummaryRow) => (row.id === null ? row.group : `${row.group} (${group_by} ${row.id})`);
      const text =
        rows.length === 0
          ? `No sales${period}. If the company has no sales data at all, describe_schema shows 0 rows.`
          : `Sales by ${group_by}${period}: ${totals.orders} orders, ${totals.units} units, ${money(totals.revenue)} in all.\n` +
            rows.map((r) => `- ${label(r)}: ${r.orders} orders, ${r.units} units, ${money(r.revenue)}`).join("\n") +
            (others ? `\n- ${others.groups} more ${group_by}(s) together: ${others.units} units, ${money(others.revenue)}` : "");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          group_by,
          from: from ?? null,
          to: to ?? null,
          rows,
          others,
          totals: { orders: totals.orders, units: totals.units, revenue: totals.revenue },
        },
      };
    },
  );
}
