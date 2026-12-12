import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { recentReportRuns, reportRunStatus } from "../reports/runs";
import {
  type ReportDetail,
  REPORT_STATUS_LIMITS,
  type ReportStatusResult,
  reportStatusResultSchema as outputSchema,
  type ReportSummary,
} from "../schemas/reports";
import { storageError, toolError } from "./errors";

// Where a sales report run stands (step 13): the step it is on, any error,
// and once the report is saved, a short summary with the headline numbers.
// Only the signed-in user's own runs in their company: another user's run,
// another company's, and an id that never existed all get the same answer.

const inputSchema = z.object({
  run_id: z
    .uuid({ error: "run_id must be the id start_sales_report returned, like 0b9c6d1e-...." })
    .optional()
    .describe("The run_id start_sales_report returned. Leave it out to list the user's latest reports."),
});

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const STATE: Record<ReportSummary["status"], string> = {
  running: "still being built",
  awaiting_approval: "ready, waiting for a company admin to approve it",
  published: "approved and published",
  refused: "refused",
  expired: "expired without approval",
  failed: "failed",
};

function summaryLine(s: ReportSummary): string {
  const state = s.status === "running" && s.finished ? "stopped" : STATE[s.status];
  return `${s.run_id} (${s.period_start} to ${s.period_end}): ${state}.`;
}

function detailText(d: ReportDetail): string {
  const lines = [`Sales report ${summaryLine(d)}`];
  if (d.status === "running" && !d.finished) {
    lines.push(`Now at step ${d.current_step ?? "starting"}. Check again in a few seconds.`);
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

export function registerGetReportStatus(server: McpServer): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Get report status",
      description:
        "Check a sales report started with start_sales_report: the step it is on, any error, and once it is ready, a " +
        "short summary with the totals and the top products and customers. Give the run_id it returned; without one, " +
        `it lists the user's ${REPORT_STATUS_LIMITS.recent} latest reports. Only the user's own reports: a report a ` +
        "colleague started is never shown here, so to approve one, call approve_report directly with its run_id. " +
        "While a report is still being built, call it again after a few seconds rather than starting a new report.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }, ctx) => {
      if (run_id === undefined) {
        let recent: ReportSummary[];
        try {
          recent = await recentReportRuns(ctx);
        } catch (error) {
          return storageError("get_report_status", error);
        }
        const result: ReportStatusResult = { report: null, recent };
        const text =
          recent.length === 0
            ? "You have no sales reports yet. Start one with start_sales_report."
            : [`Your ${recent.length} latest sales report${recent.length === 1 ? "" : "s"}, newest first:`, ...recent.map((s) => `- ${summaryLine(s)}`)].join("\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      }

      let found: ReportDetail | undefined;
      try {
        found = await reportRunStatus(ctx, run_id);
      } catch (error) {
        return storageError("get_report_status", error);
      }
      if (!found) {
        return toolError(
          // The same words whether the report doesn't exist or is a
          // colleague's, so this never tells one case from the other.
          `No sales report ${run_id} was found among your reports. Call get_report_status with no run_id to list them. ` +
            "If a colleague started it and you are asked to approve it, call approve_report with this run_id instead.",
        );
      }
      const result: ReportStatusResult = { report: found, recent: [] };
      return { content: [{ type: "text", text: detailText(found) }], structuredContent: result };
    },
  );
}
