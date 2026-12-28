import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { type InventoryDashboard, inventoryDashboard } from "../inventory/dashboard";
import { currencyNote, dashboardOutputSchema as outputSchema, money, poLabel } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { INVENTORY_DASHBOARD_URI } from "../widgets/resources";
import { storageError } from "./errors";

// The stockroom on one screen: headline numbers, and the few rows that need
// someone (low stock, late deliveries, orders waiting for approval). Every
// figure is read in one snapshot, so the numbers agree with each other.

const inputSchema = z.object({});

function summary(d: InventoryDashboard): string {
  const cur = d.currency ? ` ${d.currency}` : "";
  return [
    `Stock value ${money(d.stock_value_cents)}${cur} across ${d.products} product(s); ${d.low_count} low.`,
    `Orders: ${d.orders.open} open (${money(d.orders.open_value_cents)}${cur}), ${d.orders.waiting} waiting for approval, ${d.orders.late} late.`,
    ...(d.low.length ? [`Low: ${d.low.map((l) => `${l.sku} (${l.on_hand} on hand)`).join(", ")}.`] : []),
    ...(d.late.length ? [`Late: ${d.late.map((o) => `${poLabel(o.po_number)} expected ${o.expected_date}`).join(", ")}.`] : []),
    ...(d.waiting.length ? [`Waiting: ${d.waiting.map((o) => poLabel(o.po_number)).join(", ")}.`] : []),
    currencyNote(d.currency),
    // VERIFICATION.md, M4: a host may show the dashboard collapsed, so the
    // reply must carry the answer on its own.
    "Give the user these figures in your reply too: don't only point to the dashboard, which they may not see.",
  ].join("\n");
}

export function registerShowInventoryDashboard(server: McpServer): void {
  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Show the INVENTORY DASHBOARD for the signed-in user's company: KPI cards (stock value, products, low stock, open, " +
        "late and waiting orders) and short lists of what is low, late and waiting for approval. Use it for an overview: " +
        "\"how is the stockroom doing?\", \"anything I should deal with today?\", \"give me a summary\". Not for every " +
        "product's row (use list_stock_levels), one order (use get_purchase_order) or ordering (use open_reorder_form).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: INVENTORY_DASHBOARD_URI } },
    },
    async (_args, ctx) => {
      const { orgId } = tenantOf(ctx);
      let dashboard: InventoryDashboard;
      try {
        dashboard = await forTenant(ctx, (db) => inventoryDashboard(db, orgId), { snapshot: true });
      } catch (error) {
        return storageError("show_inventory_dashboard", error);
      }
      return { content: [{ type: "text", text: summary(dashboard) }], structuredContent: dashboard };
    },
  ).update({
    // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
    // Set through update(): registerAppTool's config type doesn't list it yet.
    scopeChallenge: requireScopes(SCOPES.read),
  });
}
