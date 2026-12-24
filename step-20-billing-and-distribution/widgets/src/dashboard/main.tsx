// Dashboard: the screen for show_dashboard. The model chose the panels and
// the server filled them; this widget only maps each panel to a block of the
// library. It draws nothing the server didn't send, and works out nothing but
// the change between two figures.
//
// The period menu asks the host to call show_dashboard again with the same
// panels and other dates (readTool), over the user's own connection.

import { type ReactNode, useState } from "react";
import {
  type ChartGroup,
  type Dashboard,
  dashboardOutputSchema,
  type PanelResult,
  type PanelType,
  type PeriodName,
  PERIODS,
  type TableView,
} from "../../../src/schemas/dashboard";
import { canCallTools, readTool, tellModel } from "../shared/call-tool";
import { Chart, type Column, InlineError, KpiCard, Panel, reportStatus, Table } from "../shared/components";
import { changeFrom, dateRange, formatCount, formatMoney, monthLabel } from "../shared/format";
import { type ToolApp, useToolApp } from "../shared/use-tool-app";
import { mountWidget, useToolData, waitingMessage } from "../shared/widget";
import "./styles.css";

const PERIOD_LABEL: Record<PeriodName, string> = {
  this_month: "This month",
  last_month: "Last month",
  this_quarter: "This quarter",
  last_quarter: "Last quarter",
  this_fiscal_year: "This fiscal year",
  last_fiscal_year: "Last fiscal year",
  last_12_months: "Last 12 months",
  all_time: "All time",
  custom: "Custom dates",
};

const GROUP_LABEL: Record<ChartGroup, string> = {
  month: "Month",
  product: "Product",
  customer: "Customer",
  category: "Category",
  city: "City",
};

const VIEW: Record<TableView, { title: string; empty: string }> = {
  orders: { title: "Latest orders", empty: "No orders in this period." },
  biggest_orders: { title: "Biggest orders", empty: "No orders in this period." },
  // Only true for some periods: see LAPSED_ALL_TIME.
  lapsed_customers: { title: "Ordered before this period, not in it", empty: "Every customer from before this period has ordered in it." },
  repeat_customers: { title: "Repeat customers", empty: "No customer ordered more than once in this period." },
  unsold_products: { title: "Products not sold", empty: "Every product sold in this period." },
};

// With all dates the server lists the customers with no order in the 90 days
// up to the latest one. Only then is "stopped ordering" a fair title: with
// last month as the period, someone who ordered the day before it is listed.
const LAPSED_ALL_TIME = {
  title: "Customers who stopped ordering",
  subtitle: "No order in the 90 days up to the latest one",
  empty: "Every customer has ordered in the 90 days up to the latest order.",
};

const PANEL_LABEL: Record<PanelType, string> = {
  kpis: "Key figures",
  chart: "Chart",
  table: "Table",
  forecast: "Forecast",
  draft: "Your draft order",
  imports: "Your latest imports",
  reports: "Your latest reports",
};

// The panels whose figures follow the period; the others are about now.
const FOLLOWS_PERIOD: readonly PanelType[] = ["kpis", "chart", "table"];

// Which panels take a whole row. Key figures and tables do, so a table's last
// column isn't cut off. The others go in pairs; one left alone takes the row.
function wideRows(panels: PanelResult[]): boolean[] {
  const wide = panels.map((panel) => panel.type === "kpis" || panel.type === "table");
  for (let i = 0; i < panels.length; i++) {
    if (wide[i]) continue;
    if (i + 1 < panels.length && !wide[i + 1]) i++; // a pair
    else wide[i] = true;
  }
  return wide;
}

function DashboardWidget() {
  const tool = useToolApp("stockroom-dashboard");
  const { data: dashboard, setData, problem } = useToolData(tool, dashboardOutputSchema, {
    failed: "show_dashboard could not build the dashboard.",
    unknownShape: "The dashboard arrived in a shape this screen doesn't know. The chat's text answer has the figures.",
  });
  const [loading, setLoading] = useState(false);

  const waiting = waitingMessage(tool, problem, dashboard !== null, {
    loading: "Building your dashboard…",
    cancelled: "The request was cancelled, so there is no dashboard to show.",
  });
  if (waiting || !dashboard) return waiting;

  const { period, panels } = dashboard;
  const usesPeriod = panels.some((panel) => FOLLOWS_PERIOD.includes(panel.type === "error" ? panel.panel : panel.type));
  const wide = wideRows(panels);
  return (
    <main className="dashboard">
      <header>
        <div>
          <h1>{dashboard.title}</h1>
          {usesPeriod && (
            <div className="w-muted">
              {dateRange(period.from, period.to)}
              {period.partial && " · partial, still in progress"}
            </div>
          )}
        </div>
        {usesPeriod && <PeriodMenu tool={tool} current={period.name} loading={loading} onLoading={setLoading} onDashboard={setData} />}
      </header>
      <div className="panels" aria-busy={loading}>
        {panels.map((panel, i) => (
          // Panels never move, and the same type can appear twice.
          <div key={i} className={wide[i] ? "is-wide" : undefined}>
            <PanelView panel={panel} period={period.name} />
          </div>
        ))}
      </div>
    </main>
  );
}

function PeriodMenu({
  tool,
  current,
  loading,
  onLoading,
  onDashboard,
}: {
  tool: ToolApp;
  current: PeriodName;
  loading: boolean;
  onLoading: (loading: boolean) => void;
  onDashboard: (dashboard: Dashboard) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  // Without the model's own input there are no panels to ask for again.
  const { app, input } = tool;
  if (!app || !canCallTools(app) || !input) return null;

  const change = async (period: PeriodName) => {
    onLoading(true);
    setError(null);
    const answer = await readTool(
      app,
      "show_dashboard",
      // The model's title may name the old period ("Last quarter"), so the new
      // screen is titled by its own.
      { title: PERIOD_LABEL[period], period, panels: input.panels },
      dashboardOutputSchema,
      "The dashboard could not be loaded for that period.",
    );
    onLoading(false);
    if ("error" in answer) {
      setError(answer.error);
      return;
    }
    onDashboard(answer.data);
    await tellModel(app, describe(answer.data));
  };

  return (
    <div>
      <select
        className="w-input"
        aria-label="Period"
        value={current}
        disabled={loading}
        onChange={(event) => void change(event.target.value as PeriodName)}
      >
        {/* Custom dates come from the chat, so it is listed only while it is on. */}
        {PERIODS.filter((period) => period !== "custom" || current === "custom").map((period) => (
          <option key={period} value={period}>
            {PERIOD_LABEL[period]}
          </option>
        ))}
      </select>{" "}
      {error && <InlineError>{error}</InlineError>}
    </div>
  );
}

// What the model is told after the user changes the period: dates and totals
// only. Names are company data that someone typed, so they stay out (step 16).
function describe({ period, panels }: Dashboard): string {
  const kpis = panels.find((panel) => panel.type === "kpis");
  return (
    `The user changed the dashboard's period to ${period.name} (${dateRange(period.from, period.to)}${period.partial ? ", partial" : ""}).` +
    (kpis ? ` It now shows ${formatCount(kpis.current.orders)} orders and ${formatMoney(kpis.current.revenue)} revenue.` : "")
  );
}

function PanelView({ panel, period }: { panel: PanelResult; period: PeriodName }): ReactNode {
  switch (panel.type) {
    case "kpis": {
      const { current, previous } = panel;
      const item = (label: string, key: keyof typeof current, format: (value: number) => string) => ({
        label,
        value: format(current[key]),
        ...(previous && { change: changeFrom(current[key], previous[key]) }),
      });
      return (
        <KpiCard
          title={PANEL_LABEL.kpis}
          subtitle={previous && `Compared with ${dateRange(previous.from, previous.to)}`}
          items={[
            item("Revenue", "revenue", formatMoney),
            item("Orders", "orders", formatCount),
            item("Units", "units", formatCount),
            item("Average order", "average_order_value", formatMoney),
          ]}
        />
      );
    }
    case "chart":
      return (
        <Chart
          title={`Revenue by ${panel.group_by}`}
          kind={panel.group_by === "month" ? "trend" : "ranking"}
          groupLabel={GROUP_LABEL[panel.group_by]}
          points={panel.rows.map((row) => ({
            key: String(row.id ?? row.group),
            label: panel.group_by === "month" ? monthLabel(row.group) : row.group,
            revenue: row.revenue,
            orders: row.orders,
            units: row.units,
          }))}
          note={panel.others && `Not shown: ${formatCount(panel.others.groups)} more, ${formatMoney(panel.others.revenue)} together.`}
          empty="No sales in this period."
        />
      );
    case "table":
      return (
        <Table
          {...(panel.view === "lapsed_customers" && period === "all_time" ? LAPSED_ALL_TIME : VIEW[panel.view])}
          note={panel.more && "There are more. Ask in the chat to see them."}
          columns={panel.columns.map((column, i): Column<TableRow> => ({
            key: String(i),
            label: column.label,
            numeric: column.format === "count" || column.format === "money",
            wrap: column.format === "text",
            value: (row) => row.cells[i] ?? null,
            format: (row) => cell(row.cells[i] ?? null, column.format),
          }))}
          rows={panel.rows.map((cells, id) => ({ id, cells }))}
          rowKey={(row) => row.id}
          sortable
        />
      );
    case "forecast":
      return (
        <Chart
          title={PANEL_LABEL.forecast}
          kind="trend"
          groupLabel="Month"
          points={[
            ...panel.actual.map((month) => ({ key: month.month, label: monthLabel(month.month), revenue: month.revenue })),
            ...panel.estimate.map((month) => ({ key: month.month, label: monthLabel(month.month), revenue: month.revenue, estimate: true })),
          ]}
          note={panel.method}
          empty="Not enough data for a forecast."
        />
      );
    case "draft":
      return (
        <Table
          title={PANEL_LABEL.draft}
          subtitle={panel.draft && (panel.draft.customer ?? "No customer chosen yet")}
          note={panel.draft && "Not placed yet. Prices are set when the order is submitted; ask in the chat to submit it."}
          columns={[
            { key: "product", label: "Product", wrap: true, value: (line) => line.product },
            { key: "quantity", label: "Quantity", numeric: true, value: (line) => line.quantity, format: (line) => formatCount(line.quantity) },
          ]}
          rows={panel.draft?.items ?? []}
          rowKey={(line) => line.product_id}
          empty={panel.draft ? "The draft has no products yet." : "You have no draft order."}
        />
      );
    case "imports":
      return (
        <Table
          title={PANEL_LABEL.imports}
          columns={[
            { key: "started", label: "Started", value: (row) => row.created_at.slice(0, 10) },
            { key: "status", label: "Status", wrap: true, value: (row) => row.status, format: (row) => (row.reason ? `${row.status}: ${row.reason}` : row.status) },
            { key: "saved", label: "Saved", numeric: true, value: (row) => row.rows_saved, format: (row) => `${formatCount(row.rows_saved)} of ${formatCount(row.total_rows)}` },
            { key: "failed", label: "Failed", numeric: true, value: (row) => row.rows_failed, format: (row) => formatCount(row.rows_failed) },
          ]}
          rows={panel.imports}
          rowKey={(row) => row.import_id}
          empty="You have no imports."
        />
      );
    case "reports":
      return (
        <Table
          title={PANEL_LABEL.reports}
          columns={[
            { key: "period", label: "Covers", wrap: true, value: (row) => row.period_start, format: (row) => `${monthLabel(row.period_start)} to ${monthLabel(row.period_end)}` },
            { key: "status", label: "Status", wrap: true, value: (row) => reportStatus(row).label },
            { key: "started", label: "Started", value: (row) => row.created_at.slice(0, 10) },
          ]}
          rows={panel.reports}
          rowKey={(row) => row.run_id}
          empty="You have no reports."
        />
      );
    case "error":
      return (
        <Panel title={PANEL_LABEL[panel.panel]}>
          <InlineError>{panel.message}</InlineError>
        </Panel>
      );
  }
}

type TableRow = { id: number; cells: (string | number | null)[] };

function cell(value: string | number | null, format: "text" | "date" | "count" | "money"): string {
  if (value === null) return "–";
  if (typeof value !== "number") return value;
  return format === "money" ? formatMoney(value) : format === "count" ? formatCount(value) : String(value);
}

mountWidget(DashboardWidget);
