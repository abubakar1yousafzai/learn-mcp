import { OPEN_REPORT_STATUSES, type ReportDetail, type ReportSummary } from "../schemas/report-status";
import { progressOf, sizeOf } from "./progress";

export { progressOf, sizeOf };

// How a sales report reads as text for the model. One place, so
// get_report_status (step 13) and a finished task's result (step 14) say
// the same thing about the same report.

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const STATE: Record<ReportSummary["status"], string> = {
  running: "still being built",
  awaiting_confirmation: "waiting for you to confirm its size",
  awaiting_approval: "ready, waiting for a company admin to approve it",
  published: "approved and published",
  refused: "refused",
  expired: "expired without approval",
  failed: "failed",
  cancelled: "cancelled",
};

export function summaryLine(s: ReportSummary): string {
  const state = OPEN_REPORT_STATUSES.includes(s.status) && s.finished ? "stopped" : STATE[s.status];
  return `${s.run_id} (${s.period_start} to ${s.period_end}): ${state}.`;
}

export function detailText(d: ReportDetail): string {
  const lines = [`Sales report ${summaryLine(d)}`];
  if (d.status === "running" && !d.finished) {
    const progress = progressOf(d);
    lines.push(`${progress ?? `Now at step ${d.current_step ?? "starting"}.`} Check again in a few seconds.`);
  }
  if (d.status === "awaiting_confirmation" && !d.finished) {
    lines.push(`${sizeOf(d)} It is waiting for the person who started it to confirm, through the task's form.`);
  }
  if (d.error) lines.push(`Error: ${d.error}`);
  if (d.summary) lines.push(d.summary);
  if (d.totals) {
    if (d.totals.top_products.length > 0) {
      lines.push(`Top products: ${d.totals.top_products.map((p) => `${p.name} ${money(p.revenue)}`).join(", ")}.`);
    }
    if (d.totals.top_customers.length > 0) {
      lines.push(`Top customers: ${d.totals.top_customers.map((c) => `${c.name} ${money(c.revenue)}`).join(", ")}.`);
    }
  }
  return lines.join("\n");
}
