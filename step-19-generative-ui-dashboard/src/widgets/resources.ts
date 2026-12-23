import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one
// self-contained page per widget, imported here as a string.
import orderFormHtml from "../../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../../widgets/dist/sales-chart.html?raw";
import taskStatusHtml from "../../widgets/dist/task-status.html?raw";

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

const WIDGETS = [
  {
    uri: ORDERS_TABLE_URI,
    name: "orders_table",
    title: "Orders table",
    description: "Orders table: the company's individual orders, sortable, with Load more. Shown with list_orders.",
    html: ordersTableHtml,
  },
  {
    uri: SALES_CHART_URI,
    name: "sales_chart",
    title: "Sales chart",
    description: "Sales chart: revenue by month (a trend) or by product or customer (a ranking), switchable. Shown with get_sales_summary.",
    html: salesChartHtml,
  },
  {
    uri: ORDER_FORM_URI,
    name: "order_form",
    title: "Order form",
    description: "Order form: pick a customer, products and quantities, then save; the button calls create_order. Shown with open_order_form.",
    html: orderFormHtml,
  },
  {
    uri: TASK_STATUS_URI,
    name: "task_status",
    title: "Sales report status",
    description:
      "Sales report status: the report's progress while it is built (page by page), then the finished report with its " +
      "totals and top products and customers. Shown with generate_sales_report.",
    html: taskStatusHtml,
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
