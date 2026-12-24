import type { ChartGroup } from "../schemas/dashboard";
import { GROUP_BY, type GroupBy } from "../schemas/sales";
import { LINES } from "./questions";

// The groupings live with the output schema, which the SalesChart widget
// shares; re-exported here for the tool and the SQL below.
export { GROUP_BY, type GroupBy };

// The SQL behind get_sales_summary and the dashboard's charts, which can also
// group by category and city (step 19). Every query starts from LINES, the same
// company- and date-scoped order lines answer_business_question uses, so a
// summary and a question over the same dates always agree.
//
// Parameters: $1 company, $2 from, $3 to (as in LINES), $4 how many groups.

// One row per group. `id` is the product_id or customer_id (null for a
// month, category or city), so the model can pass it straight to list_orders or create_order.
export type SummaryRow = { group: string; id: number | null; orders: number; units: number; revenue: number };
export type Totals = { orders: number; units: number; revenue: number; groups: number };

// The groups themselves. Months: the latest $4, shown oldest first, so a
// trend reads left to right. The others: the top $4 by revenue.
export const GROUP_SQL: Record<ChartGroup, string> = {
  month: `${LINES},
    g as (
      select date_trunc('month', order_date) as m,
             count(distinct order_id)::int as orders,
             sum(quantity)::int as units,
             round(sum(revenue), 2)::float8 as revenue
      from lines
      group by 1
    )
    select to_char(m, 'YYYY-MM') as "group", null::int as id, orders, units, revenue
    from (select * from g order by m desc limit $4) latest
    order by m`,

  product: `${LINES},
    g as (
      select product_id as id,
             count(distinct order_id)::int as orders,
             sum(quantity)::int as units,
             round(sum(revenue), 2)::float8 as revenue
      from lines
      group by product_id
    )
    select p.name as "group", g.id, g.orders, g.units, g.revenue
    from g
    join products p on p.org_id = $1 and p.product_id = g.id
    order by g.revenue desc, g.id
    limit $4`,

  customer: `${LINES},
    g as (
      select customer_id as id,
             count(distinct order_id)::int as orders,
             sum(quantity)::int as units,
             round(sum(revenue), 2)::float8 as revenue
      from lines
      group by customer_id
    )
    select c.name as "group", g.id, g.orders, g.units, g.revenue
    from g
    join customers c on c.org_id = $1 and c.customer_id = g.id
    order by g.revenue desc, g.id
    limit $4`,

  category: `${LINES}
    select ca.name as "group", null::int as id,
           count(distinct l.order_id)::int as orders,
           sum(l.quantity)::int as units,
           round(sum(l.revenue), 2)::float8 as revenue
    from lines l
    join products p on p.org_id = $1 and p.product_id = l.product_id
    join categories ca on ca.org_id = $1 and ca.category_id = p.category_id
    group by ca.name
    order by revenue desc, ca.name
    limit $4`,

  city: `${LINES}
    select cu.city as "group", null::int as id,
           count(distinct l.order_id)::int as orders,
           sum(l.quantity)::int as units,
           round(sum(l.revenue), 2)::float8 as revenue
    from lines l
    join customers cu on cu.org_id = $1 and cu.customer_id = l.customer_id
    group by cu.city
    order by revenue desc, cu.city
    limit $4`,
};

// The whole period's totals, and how many groups exist in it, so the tool can
// say what the top N leave out. Takes only $1 to $3.
const GROUP_KEY: Record<ChartGroup, string> = {
  month: "date_trunc('month', order_date)",
  product: "product_id",
  customer: "customer_id",
  category:
    "(select ca.name from products p join categories ca on ca.org_id = p.org_id and ca.category_id = p.category_id " +
    "where p.org_id = $1 and p.product_id = lines.product_id)",
  city: "(select cu.city from customers cu where cu.org_id = $1 and cu.customer_id = lines.customer_id)",
};

export const TOTALS_SQL: Record<ChartGroup, string> = Object.fromEntries(
  Object.entries(GROUP_KEY).map(([groupBy, key]) => [
    groupBy,
    `${LINES}
     select count(distinct order_id)::int as orders,
            coalesce(sum(quantity), 0)::int as units,
            round(coalesce(sum(revenue), 0), 2)::float8 as revenue,
            count(distinct ${key})::int as groups
     from lines`,
  ]),
) as Record<ChartGroup, string>;

// What the shown rows leave out, added together; null when they are all there.
// Orders aren't given: one order can be in several groups, so they don't add up.
export function leftOver(rows: SummaryRow[], totals: Totals): { groups: number; units: number; revenue: number } | null {
  const groups = totals.groups - rows.length;
  if (groups <= 0) return null;
  const cents = (value: number) => Math.round(value * 100);
  return {
    groups,
    units: totals.units - rows.reduce((sum, row) => sum + row.units, 0),
    // In cents, so the leftover isn't off by a floating-point crumb.
    revenue: (cents(totals.revenue) - rows.reduce((sum, row) => sum + cents(row.revenue), 0)) / 100,
  };
}
