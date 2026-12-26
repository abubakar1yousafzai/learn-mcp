import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";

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
// Stockroom Inventory's four widgets (stock table, reorder form,
// purchase-order card, KPI dashboard) are added to WIDGETS in instruction 5.
// Every description has the same three parts: what the screen shows, when to
// use it, and which other screen fits when it doesn't.
type Widget = { uri: string; name: string; title: string; description: string; html: string };

const WIDGETS: readonly Widget[] = [];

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
