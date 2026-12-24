import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type McpServer, requireScopes, type ServerContext } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { errorForLog } from "../db/log-error";
import { recentImports } from "../imports/store";
import { recentReportRuns } from "../reports/runs";
import { isSalesPanel, type SalesPanel, salesPanels } from "../sales/dashboard";
import { FISCAL_PERIODS, type Period, resolvePeriod } from "../sales/period";
import { type Dashboard, dashboardInputSchema, dashboardOutputSchema, type PanelRequest, type PanelResult } from "../schemas/dashboard";
import { readSettings } from "../settings/settings";
import { userStateFor } from "../state/user-state-client";
import { DASHBOARD_URI } from "../widgets/resources";
import { dashboardText } from "./dashboard-text";
import { storageError, toolError } from "./errors";
import { dateRangeError } from "./inputs";

// The intent-driven dashboard (step 19). The model turns the user's question
// into a period and 1 to 6 approved panels; this tool fills them. It only
// reads, and everything it reads is already scoped elsewhere: sales to the
// caller's company, and the draft, imports and reports to the caller.

export function registerShowDashboard(server: McpServer): void {
  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Sales dashboard",
      description:
        "Show a sales DASHBOARD: one screen made of the panels you choose, filled by the server with the user's " +
        "company's live data, in dollars. Use it when the question is about how the business did, or needs more than " +
        "one view. Choose the panels that answer the question, for example: 'how did we do last quarter?' = kpis, " +
        "chart by month, chart by product. 'last quarter's sales forecast' = kpis, forecast. 'who are our biggest " +
        "customers, and who stopped ordering?' = period all_time, chart by customer, table lapsed_customers. 'what's selling and what " +
        "isn't?' = chart by product, chart by category, table unsold_products. 'my pending imports and my draft " +
        "order' = imports, draft. Not for one chart alone (use get_sales_summary), not for a list of orders to page " +
        "through (use list_orders), and not for placing an order (use open_order_form). One call makes the whole " +
        "screen: don't call other tools for the same figures. Afterwards, say in two or three sentences what the " +
        "figures show, without repeating them all, and call a partial period or an estimate what it is.",
      inputSchema: dashboardInputSchema,
      outputSchema: dashboardOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: DASHBOARD_URI } },
    },
    async ({ title, period: name, from, to, panels }, ctx) => {
      if (name === "custom" && (!from || !to)) return toolError("A custom period needs both from and to, as YYYY-MM-DD.");
      if (name !== "custom" && (from || to)) {
        return toolError(`from and to only go with period custom. Leave them out for ${name}, or set period to custom.`);
      }
      const rangeError = dateRangeError(from, to);
      if (rangeError) return toolError(rangeError);

      const today = new Date().toISOString().slice(0, 10);
      const sales = panels.filter(isSalesPanel);
      let period: Period;
      let calendar = "";
      let salesResults: PanelResult[];
      let own: (PanelResult | null)[];
      try {
        let fiscalYearStart: number | undefined;
        if (FISCAL_PERIODS.includes(name)) {
          const { settings } = await readSettings(ctx);
          fiscalYearStart = settings?.fiscal_year_start_month;
          calendar = settings
            ? ` The company's fiscal year starts in month ${settings.fiscal_year_start_month}.`
            : " The company has no settings, so this counts calendar quarters and years.";
        }
        period = resolvePeriod(name, { today, fiscalYearStart, ...(from && to && { custom: { from, to } }) });
        // The sales panels share one connection; the user's own things are
        // read beside them.
        [salesResults, own] = await Promise.all([
          sales.length > 0 ? salesPanels(ctx, sales, period, today) : [],
          Promise.all(panels.map((panel) => (isSalesPanel(panel) ? null : ownPanel(ctx, panel)))),
        ]);
      } catch (error) {
        return storageError("show_dashboard", error);
      }

      const next = salesResults.values();
      const dashboard: Dashboard = {
        title,
        period: { name, from: period.range?.from ?? null, to: period.range?.to ?? null, partial: period.partial },
        // Back in the order the model asked for.
        panels: own.map((panel) => panel ?? next.next().value!),
      };
      return { content: [{ type: "text", text: dashboardText(dashboard, calendar) }], structuredContent: dashboard };
    },
  ).update({
    // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
    // Set through update(), as in get-sales-summary.ts.
    scopeChallenge: requireScopes(SCOPES.read),
  });
}

// The user's own draft, imports or reports. If one can't be read, only its
// panel says so: the rest of the screen still answers the question.
async function ownPanel(ctx: ServerContext, { type }: Exclude<PanelRequest, SalesPanel>): Promise<PanelResult> {
  try {
    switch (type) {
      case "draft": {
        const { stub, owner } = userStateFor(ctx);
        return { type, draft: await stub.viewDraft(owner) };
      }
      case "imports":
        return { type, imports: await recentImports(ctx) };
      case "reports":
        return { type, reports: await recentReportRuns(ctx) };
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "dashboard_panel_error", panel: type, error: errorForLog(error) }));
    return { type: "error", panel: type, message: "This could not be read just now. Ask again in a moment." };
  }
}
