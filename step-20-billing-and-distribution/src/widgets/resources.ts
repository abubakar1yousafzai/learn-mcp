import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one
// self-contained page per widget, imported here as a string.
import dashboardHtml from "../../widgets/dist/dashboard.html?raw";
import orderFormHtml from "../../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../../widgets/dist/sales-chart.html?raw";
import taskStatusHtml from "../../widgets/dist/task-status.html?raw";
import planHtml from "../../widgets/dist/plan.html?raw";

// The widgets, served as ui:// resources. A tool names one in
// _meta.ui.resourceUri; the host reads it with resources/read and renders it
// in a sandboxed iframe next to the tool's result.
//
// Each page is the same for every user and every company: no data is baked
// into it. The data arrives separately, as the tool result, which the tool
// has already scoped to the caller's company. So these resources can be
// cached by anyone, and nothing here needs the tenant.

export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
export const DASHBOARD_URI = "ui://stockroom/dashboard.html";
export const PLAN_URI = "ui://stockroom/plan.html";

// Every description has the same three parts: what the screen shows, when to
// use it, and which other screen fits when it doesn't.
const WIDGETS = [
  {
    uri: DASHBOARD_URI,
    name: "dashboard",
    title: "Sales dashboard",
    description:
      "Sales dashboard: 1 to 6 panels on one screen (KPI cards, charts, short tables, a forecast, and the user's draft, imports " +
      "and reports), for a question that needs more than one view, like how the business did. For one chart use the sales " +
      "chart, and to page through orders the orders table. Shown with show_dashboard.",
    html: dashboardHtml,
  },
  {
    uri: ORDERS_TABLE_URI,
    name: "orders_table",
    title: "Orders table",
    description:
      "Orders table: the company's individual orders, sortable, with Load more, for finding and reading orders. For totals, " +
      "trends or rankings use the sales chart. Shown with list_orders.",
    html: ordersTableHtml,
  },
  {
    uri: SALES_CHART_URI,
    name: "sales_chart",
    title: "Sales chart",
    description:
      "Sales chart: revenue by month (a trend) or by product or customer (a ranking), switchable, for one question about " +
      "sales. For individual orders use the orders table, and for several views at once the dashboard. Shown with get_sales_summary.",
    html: salesChartHtml,
  },
  {
    uri: ORDER_FORM_URI,
    name: "order_form",
    title: "Order form",
    description:
      "Order form: pick a customer, products and quantities, then save; the button calls create_order. The only screen that " +
      "saves an order. To look at orders use the orders table. Shown with open_order_form.",
    html: orderFormHtml,
  },
  {
    uri: TASK_STATUS_URI,
    name: "task_status",
    title: "Sales report status",
    description:
      "Sales report status: the report's progress while it is built (page by page), then the finished report with its " +
      "totals and top products and customers. For a report that is kept and approved; for a quick look at sales use the " +
      "sales chart or the dashboard. Shown with generate_sales_report.",
    html: taskStatusHtml,
  },
  {
    uri: PLAN_URI,
    name: "plan",
    title: "Plan and usage",
    description:
      "Plan and usage: the company's plan, a bar of this month's credits used and left, and when they reset. It shows " +
      "the plan only and takes no payment: an upgrade is asked for in the chat. For sales numbers use the sales chart or " +
      "the dashboard. Shown with get_my_plan.",
    html: planHtml,
  },
] as const;

// Standard MCP Apps resource metadata, the same for every host.
// - No csp: the default is to block every outside origin, which is what we
//   want. A widget never fetches anything itself; it asks the host to call
//   one of this server's tools (app.callServerTool).
// - prefersBorder: true asks the host to draw its own card around the
//   widget, since hosts' defaults differ.
const UI_META = { ui: { prefersBorder: true } };

export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { title: widget.title, description: widget.description, _meta: UI_META },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: UI_META }],
      }),
    );
  }
}
