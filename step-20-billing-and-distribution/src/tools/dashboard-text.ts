import type { Dashboard, PanelResult } from "../schemas/dashboard";
import { summaryLine as reportLine } from "../reports/text";
import { draftText } from "./draft-text";
import { importLine } from "./get-import-status";

// The dashboard as text: the whole answer for a client without widgets, and
// what the model reads to talk about the screen. Every panel, in its order.

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Worked out here, so the model doesn't do the arithmetic.
function change(current: number, previous: number): string {
  if (previous === 0) return current === 0 ? "none in either period" : "none the period before";
  const percent = Math.round(((current - previous) / previous) * 100);
  return percent === 0 ? "about the same" : `${percent > 0 ? "up" : "down"} ${Math.abs(percent)}%`;
}

const list = (title: string, lines: string[], empty: string) =>
  lines.length === 0 ? `${title}: ${empty}` : `${title}:\n${lines.map((line) => `- ${line}`).join("\n")}`;

// What a table lists, where its name alone could mislead the model.
const tableMeaning = (view: string, period: string) =>
  view !== "lapsed_customers" ? "" : period === "all_time" ? " (no order in the 90 days up to the latest one)" : " (ordered before this period and not in it; they may not have stopped)";

function panelText(panel: PanelResult, period: string): string {
  switch (panel.type) {
    case "kpis": {
      const { current: now, previous: before } = panel;
      const line = (label: string, value: string, a: number, b: number | undefined) => `${label}: ${value}${b === undefined ? "" : ` (${change(a, b)})`}`;
      return list(
        before ? `Key figures, compared with ${before.from} to ${before.to}` : "Key figures",
        [
          line("Revenue", money(now.revenue), now.revenue, before?.revenue),
          line("Orders", String(now.orders), now.orders, before?.orders),
          line("Units", String(now.units), now.units, before?.units),
          line("Average order", money(now.average_order_value), now.average_order_value, before?.average_order_value),
        ],
        "",
      );
    }
    case "chart":
      return list(
        `Revenue by ${panel.group_by}`,
        [
          ...panel.rows.map((r) => `${r.group}${r.id === null ? "" : ` (${panel.group_by} ${r.id})`}: ${money(r.revenue)}, ${r.orders} orders, ${r.units} units`),
          ...(panel.others ? [`${panel.others.groups} more together: ${money(panel.others.revenue)}`] : []),
        ],
        "no sales in this period.",
      );
    case "table":
      return list(
        `Table ${panel.view}${tableMeaning(panel.view, period)}`,
        [
          ...panel.rows.map((row) =>
            row
              .map((value, i) => {
                const { label, format } = panel.columns[i]!;
                return `${label}: ${value === null ? "none" : format === "money" ? money(Number(value)) : value}`;
              })
              .join(", "),
          ),
          ...(panel.more ? ["and more, not shown"] : []),
        ],
        "none.",
      );
    case "forecast":
      return list(
        "Forecast",
        [
          ...panel.actual.map((m) => `${m.month}: ${money(m.revenue)} (actual)`),
          ...panel.estimate.map((m) => `${m.month}: ${money(m.revenue)} (estimate)`),
          panel.method,
        ],
        "",
      );
    case "draft":
      return draftText(panel.draft);
    case "imports":
      return list("The user's latest imports", panel.imports.map(importLine), "none.");
    case "reports":
      return list("The user's latest reports", panel.reports.map(reportLine), "none.");
    case "error":
      return `The ${panel.panel} panel could not be shown: ${panel.message}`;
  }
}

export function dashboardText({ title, period, panels }: Dashboard, calendar: string): string {
  const dates = period.from ? `${period.from} to ${period.to}` : "all dates";
  return [
    `Dashboard "${title}", ${period.name} (${dates}${period.partial ? ", partial: still running" : ""}).${calendar}`,
    ...panels.map((panel) => panelText(panel, period.name)),
  ].join("\n\n");
}
