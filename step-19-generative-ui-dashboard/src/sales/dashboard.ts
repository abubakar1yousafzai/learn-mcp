import type { ServerContext } from "@modelcontextprotocol/server";
import { type DbClient, forTenant } from "../db/tenant";
import { DASHBOARD_LIMITS, type PanelRequest, type PanelResult, type SalesFigures, type TableView } from "../schemas/dashboard";
import { tenantOf } from "../tenant/context";
import { forecast, forecastBasis } from "./forecast";
import { LIST_ORDERS_SQL } from "./orders";
import { type DateRange, monthEnd, monthStart, type Period } from "./period";
import { QUESTIONS } from "./questions";
import { GROUP_SQL, leftOver, type SummaryRow, type Totals, TOTALS_SQL } from "./summary";

// The dashboard's sales panels, read from Neon. No new figures: each panel
// runs the same reviewed SQL as get_sales_summary, answer_business_question
// or list_orders, so the dashboard and those tools always agree.

const SALES_PANELS = ["kpis", "chart", "table", "forecast"] as const;
export type SalesPanel = Extract<PanelRequest, { type: (typeof SALES_PANELS)[number] }>;
export const isSalesPanel = (panel: PanelRequest): panel is SalesPanel => (SALES_PANELS as readonly string[]).includes(panel.type);

// A chart by month shows the latest months; a ranking its top groups.
const CHART_ROWS = { trend: 36, ranking: 10 } as const;

/**
 * Every sales panel, in the order asked. One snapshot of the data for all of
 * them, so an order saved meanwhile can't show in the chart and not in the
 * KPI. One query after the other: they share one connection.
 */
export function salesPanels(ctx: ServerContext, panels: SalesPanel[], period: Period, today: string): Promise<PanelResult[]> {
  // The company always comes from the token, never from the arguments.
  const { orgId } = tenantOf(ctx);
  return forTenant(
    ctx,
    async (db) => {
      const results: PanelResult[] = [];
      for (const panel of panels) results.push(await readPanel(db, orgId, panel, period, today));
      return results;
    },
    { snapshot: true },
  );
}

function readPanel(db: DbClient, orgId: string, panel: SalesPanel, period: Period, today: string): Promise<PanelResult> {
  switch (panel.type) {
    case "kpis":
      return kpis(db, orgId, period);
    case "chart":
      return chart(db, orgId, panel.group_by, period.range);
    case "table":
      return table(db, orgId, panel.view, panel.limit ?? DASHBOARD_LIMITS.tableRows, period.range);
    case "forecast":
      return forecastPanel(db, orgId, today);
  }
}

// $1 to $3 of every query: the company and the dates.
const scope = (orgId: string, range: DateRange | null) => [orgId, range?.from ?? null, range?.to ?? null];

async function figures(db: DbClient, orgId: string, range: DateRange | null): Promise<SalesFigures> {
  const { rows } = await db.query<Totals>(TOTALS_SQL.month, scope(orgId, range));
  const { orders, units, revenue } = rows[0] ?? { orders: 0, units: 0, revenue: 0 };
  return { orders, units, revenue, average_order_value: orders === 0 ? 0 : Math.round((revenue * 100) / orders) / 100 };
}

async function kpis(db: DbClient, orgId: string, { range, previous }: Period): Promise<PanelResult> {
  const current = await figures(db, orgId, range);
  return { type: "kpis", current, previous: previous && { ...(await figures(db, orgId, previous)), ...previous } };
}

async function chart(
  db: DbClient,
  orgId: string,
  group_by: Extract<SalesPanel, { type: "chart" }>["group_by"],
  range: DateRange | null,
): Promise<PanelResult> {
  const limit = group_by === "month" ? CHART_ROWS.trend : CHART_ROWS.ranking;
  const { rows } = await db.query<SummaryRow>(GROUP_SQL[group_by], [...scope(orgId, range), limit]);
  const totals = await db.query<Totals>(TOTALS_SQL[group_by], scope(orgId, range));
  const others = totals.rows[0] ? leftOver(rows, totals.rows[0]) : null;
  return { type: "chart", group_by, rows, others: others && { groups: others.groups, revenue: others.revenue } };
}

type Format = Extract<PanelResult, { type: "table" }>["columns"][number]["format"];
type TableSpec = { sql: string; params: (scope: unknown[], limit: number) => unknown[]; columns: [key: string, label: string, format: Format][] };

const limited = (scoped: unknown[], limit: number) => [...scoped, limit];

// Each table: its SQL, and which of its columns to show under what heading.
const TABLES: Record<TableView, TableSpec> = {
  orders: {
    sql: LIST_ORDERS_SQL,
    // No customer, product or cursor filter.
    params: (scoped, limit) => [...scoped, null, null, null, null, limit],
    columns: [
      ["order_no", "Order", "text"],
      ["order_date", "Date", "date"],
      ["customer", "Customer", "text"],
      ["units", "Units", "count"],
      ["total", "Total", "money"],
    ],
  },
  biggest_orders: {
    sql: QUESTIONS.biggest_orders.sql,
    params: limited,
    columns: [
      ["order_no", "Order", "text"],
      ["order_date", "Date", "date"],
      ["customer", "Customer", "text"],
      ["value", "Total", "money"],
    ],
  },
  lapsed_customers: {
    sql: QUESTIONS.lapsed_customers.sql,
    params: limited,
    columns: [
      ["customer", "Customer", "text"],
      ["city", "City", "text"],
      ["last_order", "Last order", "date"],
      ["lifetime_revenue", "Spent in all", "money"],
    ],
  },
  repeat_customers: {
    sql: QUESTIONS.repeat_customers.sql,
    params: limited,
    columns: [
      ["customer", "Customer", "text"],
      ["orders", "Orders", "count"],
      ["first_order", "First order", "date"],
      ["last_order", "Last order", "date"],
    ],
  },
  unsold_products: {
    sql: QUESTIONS.unsold_products.sql,
    params: limited,
    columns: [
      ["product", "Product", "text"],
      ["category", "Category", "text"],
      ["list_price", "List price", "money"],
      ["last_sold", "Last sold", "date"],
    ],
  },
};

async function table(db: DbClient, orgId: string, view: TableView, limit: number, range: DateRange | null): Promise<PanelResult> {
  const { sql, params, columns } = TABLES[view];
  // One row more than shown, to learn whether there are more.
  const { rows } = await db.query<Record<string, string | number | null>>(sql, params(scope(orgId, range), limit + 1));
  return {
    type: "table",
    view,
    columns: columns.map(([, label, format]) => ({ label, format })),
    rows: rows.slice(0, limit).map((row) => columns.map(([key]) => row[key] ?? null)),
    more: rows.length > limit,
  };
}

async function forecastPanel(db: DbClient, orgId: string, today: string): Promise<PanelResult> {
  const { first, last } = forecastBasis(today);
  const sales = await db.query<SummaryRow>(GROUP_SQL.month, [orgId, monthStart(first), monthEnd(last), last - first + 1]);
  const start = await db.query<{ day: string | null }>("select to_char(min(order_date), 'YYYY-MM-DD') as day from orders where org_id = $1", [orgId]);
  return {
    type: "forecast",
    ...forecast(today, sales.rows.map((row) => ({ month: row.group, revenue: row.revenue })), start.rows[0]?.day ?? null),
  };
}
