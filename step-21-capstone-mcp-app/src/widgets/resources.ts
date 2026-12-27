import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import inventoryDashboardHtml from "../../widgets/dist/inventory-dashboard.html?raw";
import purchaseOrderCardHtml from "../../widgets/dist/purchase-order-card.html?raw";
import reorderFormHtml from "../../widgets/dist/reorder-form.html?raw";
import stockTableHtml from "../../widgets/dist/stock-table.html?raw";

// The widgets, served as ui:// resources. A tool names one in
// _meta.ui.resourceUri; the host reads it with resources/read and renders it
// in a sandboxed iframe next to the tool's result.
//
// Each page is built by `npm run build:widgets` (scripts/build-widgets.ts)
// into one self-contained file in widgets/dist/ and imported here as a string
// (`import page from "../../widgets/dist/<name>.html?raw"`).
//
// Each page is the same for every user and every company: no data is baked
// into it. The data arrives separately, as the tool result, which the tool
// has already scoped to the caller's company. So these resources can be
// cached by anyone, and nothing here needs the tenant.
//
// Stockroom Inventory's four screens. Every description has the same three
// parts: what the screen shows, when to use it, and which other screen fits
// when it doesn't. The tools that show them say the same, because the model
// picks a screen by picking a tool:
//
//   The user wants to...                         Tool                      Screen
//   see stock, or what is low, row by row        list_stock_levels         stock table
//   order stock (reorder what is low)            open_reorder_form         reorder form
//   look at, receive or decide on one order      get_purchase_order        purchase-order card
//   know how the stockroom is doing overall      show_inventory_dashboard  KPI dashboard
type Widget = { uri: string; name: string; title: string; description: string; html: string };

export const STOCK_TABLE_URI = "ui://stockroom/stock-table.html";
export const REORDER_FORM_URI = "ui://stockroom/reorder-form.html";
export const PURCHASE_ORDER_CARD_URI = "ui://stockroom/purchase-order-card.html";
export const INVENTORY_DASHBOARD_URI = "ui://stockroom/inventory-dashboard.html";

const WIDGETS: readonly Widget[] = [
  {
    uri: STOCK_TABLE_URI,
    name: "stock_table",
    title: "Stock table",
    description:
      "Stock table: every product's stock on hand, reorder point and supplier, one row each, sortable, with a low-stock " +
      "filter and Load more, for reading or looking up stock. To order what is low use the reorder form; for headline " +
      "numbers the KPI dashboard. Shown with list_stock_levels.",
    html: stockTableHtml,
  },
  {
    uri: REORDER_FORM_URI,
    name: "reorder_form",
    title: "Reorder form",
    description:
      "Reorder form: pick a supplier, check the products to order (low ones first, with their reorder quantities) and " +
      "submit a purchase order; the button calls create_purchase_order. The only screen that creates an order. To look at " +
      "stock use the stock table; for an existing order the purchase-order card. Shown with open_reorder_form.",
    html: reorderFormHtml,
  },
  {
    uri: PURCHASE_ORDER_CARD_URI,
    name: "purchase_order_card",
    title: "Purchase-order card",
    description:
      "Purchase-order card: one order's supplier, status, lines, total and expected date, with the next step (receive the " +
      "delivery, or ask a manager to approve or reject). For many orders the KPI dashboard or list_purchase_orders; to make " +
      "a new order the reorder form. Shown with get_purchase_order.",
    html: purchaseOrderCardHtml,
  },
  {
    uri: INVENTORY_DASHBOARD_URI,
    name: "inventory_dashboard",
    title: "Inventory dashboard",
    description:
      "Inventory dashboard: KPI cards (stock value, products, low stock, open, late and waiting orders) and short lists of " +
      "what is low, late and waiting for approval, for \"how is the stockroom doing?\". For every product's row use the " +
      "stock table; for one order the purchase-order card. Shown with show_inventory_dashboard.",
    html: inventoryDashboardHtml,
  },
];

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
