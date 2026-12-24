import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { lastWholeMonth, measureReportPeriod, periodEnding, RunNotStarted, startReportRun } from "../reports/runs";
import { CONFIRM_ABOVE_MONTHS, type ReportStarted } from "../schemas/reports";
import { storageError, type ToolError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// How a sales report run begins, for generate_sales_report (step 14). The
// report is built in the background by the SalesReportWorkflow
// (src/reports/workflow.ts): orders read in pages, totals by month, product
// and customer, saved to Neon for this user. A tool call is too short and too
// fragile for that; the Workflow saves each finished step, so a failure
// retries only the step that failed.
//
// Step 17: this was src/tools/start-sales-report.ts. The start_sales_report
// tool (step 13) was removed after the tool-choice eval review: it and
// generate_sales_report started the same report, and the model could pick
// either. generate_sales_report gives a client without Tasks the same plain
// run_id answer, so nothing was lost. Any member may start a report: it only
// reads the company's sales; publishing it needs another admin's approval.

export const reportInputSchema = z.object({
  end_month: z
    .string({ error: "end_month must look like 2026-11 (year, then month)." })
    // Plain syntax on purpose: clients check this pattern with their own
    // regex engines (see test/stateless.test.ts).
    .regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/, { error: "end_month must look like 2026-11 (year, then month)." })
    // Step 16: no report reaches back before the data could exist.
    .refine((month) => month >= "2000-01", { error: "end_month must be 2000-01 or later." })
    .optional()
    .describe(
      "The last month the report covers, as YYYY-MM. " +
        "Leave it out for a report up to last month (the last whole month).",
    ),
});

// Starts a run for generate_sales_report. It checks, in order: the per-user
// write limit, then the period, then counts the period's size, then records
// the run in Neon and creates its Workflow instance.
//
// A report over more than 12 months needs the user's yes first (step 14):
//   ask: "task"      the run asks through the task (input_required)
//   ask: "two-call"  no task: unless the call says confirm_size, answer with
//                    the size and start nothing; the model asks the user and
//                    calls again with confirm_size: true
// Returns the started run, the size to confirm, or the tool error to answer.
export type BeginOptions = {
  end_month: string | undefined;
  months?: number;
  ask?: "task" | "two-call";
  confirmSize?: boolean;
};

export type SizeToConfirm = { months: number; orders: number; period_start: string; period_end: string };

export async function beginSalesReport(
  ctx: ServerContext,
  { end_month, months = 12, ask = "two-call", confirmSize = false }: BeginOptions,
  tool: string,
): Promise<{ started: ReportStarted } | { confirm: SizeToConfirm } | { error: ToolError }> {
  // Starting a run counts as one write in the per-user limit.
  const limited = await checkWriteLimit(ctx, tool);
  if (limited) return { error: limited };

  const latest = lastWholeMonth();
  const endMonth = end_month ?? latest;
  if (endMonth > latest) {
    return {
      error: toolError(
        `end_month ${endMonth} is not over yet. The latest month a report can end with is ${latest}. ` +
          "Call again with that or an earlier month, or leave end_month out.",
      ),
    };
  }
  if (endMonth < "2000-01") return { error: toolError("end_month must be 2000-01 or later.") };
  const period = periodEnding(endMonth, months);

  let runId: string;
  try {
    // Counted for every report: the page progress needs the order lines.
    const size = await measureReportPeriod(ctx, period);
    const large = months > CONFIRM_ABOVE_MONTHS;
    if (large && ask === "two-call" && !confirmSize) {
      return { confirm: { months, orders: size.orders, period_start: period.periodStart.slice(0, 7), period_end: endMonth } };
    }
    const confirm = large && ask === "task" ? { months, orders: size.orders } : undefined;
    ({ runId } = await startReportRun(ctx, period, size, confirm));
  } catch (error) {
    if (error instanceof RunNotStarted) {
      return {
        error: toolError(
          "The report could not be started just now, and nothing was done. Try the same call once more. " +
            "If it fails again, tell the user reports are having trouble.",
        ),
      };
    }
    return { error: storageError(tool, error, "Nothing was started, so the same call is safe to make once more.") };
  }

  return {
    started: { run_id: runId, status: "running", period_start: period.periodStart.slice(0, 7), period_end: endMonth },
  };
}

// The plain answer for a started run (a client without Tasks): its id, and
// where to follow it.
export function startedResult(started: ReportStarted) {
  return {
    content: [
      {
        type: "text" as const,
        text:
          `Sales report ${started.run_id} started for ${started.period_start} to ${started.period_end}. It is being ` +
          "built in the background; check on it with get_report_status.",
      },
    ],
    structuredContent: started,
  };
}
