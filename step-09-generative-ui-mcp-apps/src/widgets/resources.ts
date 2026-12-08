import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one
// self-contained page per widget, imported here as a string.
import ordersTableHtml from "../../widgets/dist/orders-table.html";

// The widgets, served as ui:// resources. A tool names one in
// _meta.ui.resourceUri; the host reads it with resources/read and renders it
// in a sandboxed iframe next to the tool's result.
//
// Each page is the same for every user and every company: no data is baked
// into it. The data arrives separately, as the tool result, which the tool
// has already scoped to the caller's company. So these resources can be
// cached by anyone, and nothing here needs the tenant.

export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";

const WIDGETS = [
  {
    uri: ORDERS_TABLE_URI,
    name: "orders_table",
    title: "Orders table",
    description: "An interactive table of the company's orders, shown with list_orders results.",
    html: ordersTableHtml,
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
