import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { lastWholeMonth, measureReportPeriod, periodEnding, RunNotStarted, startReportRun } from "../reports/runs";
import { CONFIRM_ABOVE_MONTHS, type ReportStarted, reportStartedSchema as outputSchema } from "../schemas/reports";
import { storageError, type ToolError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// Starts a sales report for the signed-in user, and answers at once with the
// run id. The report is built in the background by the generate_sales_report
// Workflow (src/reports/workflow.ts): a year of orders read in pages, totals
// by month, product and customer, saved to Neon for this user. A tool call
// is too short and too fragile for that; the Workflow saves each finished
// step, so a failure retries only the step that failed.
//
// Any member may start one: it only reads the company's sales. Publishing it
// needs a company admin's approval (prompt 5).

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
      "The last month the report covers, as YYYY-MM, for the 12 months ending with it. " +
        "Leave it out for the 12 months up to last month (the last whole month).",
    ),
});

export function registerStartSalesReport(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start sales report",
      description:
        "Start a yearly sales report for the user's company: 12 months of orders, with totals by month, product and " +
        "customer and a short summary. It returns a run_id right away and builds the report in the background, which " +
        "takes from a few seconds to a minute; follow it with get_report_status. Every call starts a new report, so " +
        "don't call it twice for the same period: if a call fails without a clear answer, check get_report_status " +
        "first. For a quick look at sales without a saved report, use get_sales_summary instead.",
      inputSchema: reportInputSchema,
      outputSchema,
      // The token must carry stockroom:write (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.write),
      // Writes a new report record and starts a run (not read only), but
      // changes or removes nothing that exists (not destructive). Two calls
      // are two reports (not idempotent). Only this company's data (not open
      // world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ end_month }, ctx) => {
      const begun = await beginSalesReport(ctx, { end_month }, "start_sales_report");
      if ("error" in begun) return begun.error;
      // Always 12 months here, so never a size to confirm; the check keeps
      // the type honest.
      if ("confirm" in begun) return toolError("This report needs confirming first; use generate_sales_report.");
      return startedResult(begun.started);
    },
  );
}

// Starts a run for start_sales_report (step 13) and generate_sales_report
// (step 14), so both check the same things the same way: the per-user write
// limit, then the period, then the period's size is counted, then the run is
// recorded in Neon and its Workflow instance created.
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

// The plain answer for a started run: its id, and where to follow it.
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
