import { z } from "zod";
import { draftSchema } from "./draft";
import { importSummarySchema, STATUS_LIMITS } from "./import-status";
import { REPORT_STATUS_LIMITS, reportSummarySchema } from "./report-status";

// The dashboard's contract (step 19): what the model may ask for, and what
// the server answers. The model chooses a period and approved panels; it
// never sends a number, HTML or SQL. The server fills every panel.
//
// Used twice, like the other schemas here: the Worker advertises them on
// show_dashboard, and the dashboard widget checks the result before drawing
// anything. So this file imports nothing that belongs to the server.
//
// The descriptions are written for the model. Each panel says what it is for
// and which panel or tool fits better otherwise, because the model chooses
// from these words alone.

export const DASHBOARD_LIMITS = { titleChars: 80, panels: 6, tableRows: 10 } as const;

export const PERIODS = [
  "this_month",
  "last_month",
  "this_quarter",
  "last_quarter",
  "this_fiscal_year",
  "last_fiscal_year",
  "last_12_months",
  "all_time",
  "custom",
] as const;
export type PeriodName = (typeof PERIODS)[number];

export const CHART_GROUPS = ["month", "product", "customer", "category", "city"] as const;
export type ChartGroup = (typeof CHART_GROUPS)[number];

export const TABLE_VIEWS = ["orders", "biggest_orders", "lapsed_customers", "repeat_customers", "unsold_products"] as const;
export type TableView = (typeof TABLE_VIEWS)[number];

export const PANEL_TYPES = ["kpis", "chart", "table", "forecast", "draft", "imports", "reports"] as const;
export type PanelType = (typeof PANEL_TYPES)[number];

// ---- what the model asks for -------------------------------------------------

// strictObject: an unknown panel or an extra field (a company, a user, a
// number to show) is refused, not ignored.
export const panelRequestSchema = z.discriminatedUnion("type", [
  z
    .strictObject({ type: z.literal("kpis") })
    .describe(
      "KPI cards: revenue, orders, units and average order value for the period, each with its change from the period before. " +
        "Put it first when the user asks how the business did. Not for a trend over months (chart by month).",
    ),
  z
    .strictObject({
      type: z.literal("chart"),
      group_by: z
        .enum(CHART_GROUPS)
        .describe("month: a trend over time. product, customer, category or city: a ranking, largest first."),
    })
    .describe(
      "Revenue chart, for a trend ('how did sales move?') or a ranking ('what sells best?', 'biggest customers'). " +
        "Not for reading individual records (table).",
    ),
  z
    .strictObject({
      type: z.literal("table"),
      view: z
        .enum(TABLE_VIEWS)
        .describe(
          "orders: the latest orders. biggest_orders: the largest by value. lapsed_customers: customers who ordered before the period and not in it, or, with all_time, not in the 90 days up to the latest order. " +
            "repeat_customers: customers who ordered more than once. unsold_products: products with no sales in the period.",
        ),
      limit: z.number().int().min(1).max(DASHBOARD_LIMITS.tableRows).optional().describe("Rows to show. Default: 10, the most allowed."),
    })
    .describe(
      "A short table, for records the user reads by name: who stopped ordering, what isn't selling, the biggest orders. " +
        "At most 10 rows and no paging: when the user only wants to go through orders, use list_orders instead of a dashboard.",
    ),
  z
    .strictObject({ type: z.literal("forecast") })
    .describe(
      "Forecast: the last 3 complete months of revenue and a simple estimate for the next 3. Only when the user asks about the " +
        "future (forecast, outlook, next months). It always starts from today, whatever the period.",
    ),
  z
    .strictObject({ type: z.literal("draft") })
    .describe("The user's own unfinished draft order. Read only: to place an order, use open_order_form or submit_draft."),
  z.strictObject({ type: z.literal("imports") }).describe("The user's own latest bulk order imports and how far each has got."),
  z
    .strictObject({ type: z.literal("reports") })
    .describe("The status of the user's own latest sales reports. Starts nothing: to build a report, use generate_sales_report."),
]);
export type PanelRequest = z.infer<typeof panelRequestSchema>;

export const dashboardInputSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .max(DASHBOARD_LIMITS.titleChars)
    .describe("A short heading in the user's language, like 'Last quarter'. No figures: the server adds those."),
  period: z
    .enum(PERIODS)
    .describe(
      "The dates the kpis, chart and table panels cover. Quarters and years are the company's fiscal ones, and last_12_months is the last " +
        "12 complete months. For other dates, such as a named month, use custom with from and to. The server works out the dates and " +
        "returns them. With only draft, imports, reports or forecast it changes nothing: use this_month.",
    ),
  from: z.iso.date().optional().describe("First day (YYYY-MM-DD). Only with period custom."),
  to: z.iso.date().optional().describe("Last day, included (YYYY-MM-DD). Only with period custom."),
  panels: z
    .array(panelRequestSchema)
    .min(1)
    .max(DASHBOARD_LIMITS.panels)
    .describe("The panels, in the order to show them. Choose the fewest that answer the question, usually 2 or 3."),
});
export type DashboardInput = z.infer<typeof dashboardInputSchema>;

// ---- what the server answers -------------------------------------------------

const salesFigures = z.object({
  orders: z.number(),
  units: z.number(),
  revenue: z.number().describe("Dollars."),
  average_order_value: z.number().describe("Dollars; 0 when there are no orders."),
});
export type SalesFigures = z.infer<typeof salesFigures>;

const monthRevenue = z.object({ month: z.string().describe("YYYY-MM"), revenue: z.number().describe("Dollars.") });

export const panelResultSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("kpis"),
    current: salesFigures,
    // The period just before, to compare with; null when there is none (all_time).
    previous: salesFigures.extend({ from: z.string(), to: z.string() }).nullable(),
  }),
  z.object({
    type: z.literal("chart"),
    group_by: z.enum(CHART_GROUPS),
    rows: z.array(
      z.object({
        id: z.number().nullable().describe("product_id or customer_id; null for the other groupings."),
        group: z.string().describe("The month (YYYY-MM), or the product, customer, category or city."),
        orders: z.number(),
        units: z.number(),
        revenue: z.number().describe("Dollars."),
      }),
    ),
    others: z
      .object({ groups: z.number(), revenue: z.number() })
      .nullable()
      .describe("Groups beyond the ones shown, added together; null when every group is shown."),
  }),
  z.object({
    type: z.literal("table"),
    view: z.enum(TABLE_VIEWS),
    columns: z.array(z.object({ label: z.string(), format: z.enum(["text", "date", "count", "money"]) })).min(1),
    rows: z
      .array(z.array(z.union([z.string(), z.number(), z.null()])))
      .max(DASHBOARD_LIMITS.tableRows)
      .describe("One array per row, its values in the order of columns."),
    more: z.boolean().describe("True when there are more rows than are shown."),
  }),
  z.object({
    type: z.literal("forecast"),
    actual: z.array(monthRevenue).describe("The complete months the estimate is based on."),
    estimate: z.array(monthRevenue).describe("The next months. Empty when there is too little data for an estimate."),
    method: z.string().describe("How the estimate was made, or why there is none. Say this with the numbers."),
  }),
  z.object({ type: z.literal("draft"), draft: draftSchema.nullable() }),
  z.object({ type: z.literal("imports"), imports: z.array(importSummarySchema).max(STATUS_LIMITS.recent) }),
  z.object({ type: z.literal("reports"), reports: z.array(reportSummarySchema).max(REPORT_STATUS_LIMITS.recent) }),
  // One panel could not be read; the others still stand.
  z.object({ type: z.literal("error"), panel: z.enum(PANEL_TYPES), message: z.string() }),
]);
export type PanelResult = z.infer<typeof panelResultSchema>;

export const dashboardOutputSchema = z.object({
  title: z.string(),
  period: z.object({
    name: z.enum(PERIODS),
    from: z.string().nullable().describe("First day included; null for all_time."),
    to: z.string().nullable().describe("Last day included; null for all_time."),
    partial: z.boolean().describe("True while the period is still running, so its figures will still grow."),
  }),
  panels: z.array(panelResultSchema).min(1).max(DASHBOARD_LIMITS.panels),
});
export type Dashboard = z.infer<typeof dashboardOutputSchema>;
