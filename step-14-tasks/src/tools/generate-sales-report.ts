import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { CreateTaskResult } from "../schemas/tasks";
import { clientSupportsTasks } from "../tasks/client";
import { createdTask } from "../tasks/status";
import { beginSalesReport, reportInputSchema, startedResult } from "./start-sales-report";

// The yearly sales report as an MCP task (step 14). The same report and the
// same generate_sales_report Workflow as start_sales_report (step 13); what
// changes is how the client follows it:
//
//   client declared the Tasks extension   -> a task handle at once (the run
//                                            id), then tasks/get for progress
//                                            and, when done, the report
//   it didn't                             -> the plain answer start_sales_report
//                                            gives (run_id), then get_report_status
//
// A server must never send a task to a client that didn't declare the
// extension, so the plain answer is the fallback, not an error.
// start_sales_report and get_report_status stay as they are, for clients
// and models that know only those.
//
// No outputSchema, on purpose: the SDK checks a tool's structuredContent
// against its outputSchema, and a task handle is not a tool result (it has
// no structuredContent). The finished report's shape is get_report_status's
// (reportStatusResultSchema), in the task's result.

// SDK 2.4.0 types a tool handler's answer as a CallToolResult only; it has no
// type for the Tasks extension's CreateTaskResult yet. At run time it passes
// a tools/call answer's resultType through untouched (stampResultType), so
// the task reaches the client as written. This cast is the one place we
// step around the type, and test/tasks.test.ts checks the wire answer.
const asToolAnswer = (task: CreateTaskResult) => task as unknown as CallToolResult;

export function registerGenerateSalesReport(server: McpServer): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate sales report",
      description:
        "Build a yearly sales report for the user's company: 12 months of orders, with totals by month, product and " +
        "customer and a short summary. It runs in the background for a few seconds to a minute. If the client tracks " +
        "tasks, this returns a task to follow until it finishes with the report. Otherwise it returns a run_id: " +
        "follow it with get_report_status. Every call starts a new report, so don't call it twice for the same " +
        "period. For a quick look at sales without a saved report, use get_sales_summary instead.",
      inputSchema: reportInputSchema,
      // The same as start_sales_report: writes a new report record and starts
      // a run, changes nothing that exists, two calls are two reports, and
      // only this company's data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ end_month }, ctx): Promise<CallToolResult> => {
      const begun = await beginSalesReport(ctx, end_month, "generate_sales_report");
      if ("error" in begun) return begun.error;
      // The run's row is in Neon before this line, so tasks/get finds the
      // task from the moment the client has its id.
      if (clientSupportsTasks(ctx)) return asToolAnswer(createdTask(begun.started.run_id, new Date()));
      return startedResult(begun.started);
    },
  );
}
