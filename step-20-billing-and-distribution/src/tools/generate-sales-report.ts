import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CONFIRM_ABOVE_MONTHS, MAX_REPORT_MONTHS, type ReportSizeToConfirm } from "../schemas/reports";
import type { CreateTaskResult } from "../schemas/tasks";
import { clientSupportsTasks } from "../tasks/client";
import { createdTask } from "../tasks/status";
import { TASK_STATUS_URI } from "../widgets/resources";
import { beginSalesReport, reportInputSchema, startedResult } from "./begin-sales-report";
import { confirmationTokenField } from "./confirm";

// The sales report as an MCP task (step 14), and since step 17 the only tool
// that starts a report (start_sales_report, step 13, was removed). How the
// client follows it depends on the client:
//
//   client declared the Tasks extension   -> a task handle at once (the run
//                                            id), then tasks/get for progress
//                                            and, when done, the report;
//                                            tasks/cancel stops it
//   it didn't                             -> the plain answer (a run_id)
//                                            then get_report_status
//
// A server must never send a task to a client that didn't declare the
// extension, so the plain answer is the fallback, not an error.
// get_report_status and approve_report work with that run_id, for clients
// and models that know only those.
//
// A report over more than 12 months asks the user to confirm its size first:
//   with Tasks     the task moves to input_required, with a form stating the
//                  size; the Workflow waits for the answer (tasks/update)
//   without Tasks  two calls: the first answers with the size and starts
//                  nothing; the model asks the user, then calls again with
//                  confirm_size: true
//
// No outputSchema, on purpose: the SDK checks a tool's structuredContent
// against its outputSchema, and a task handle is not a tool result (it has
// no structuredContent). The finished report's shape is get_report_status's
// (reportStatusResultSchema), in the task's result.

const inputSchema = reportInputSchema.extend({
  months: z
    .number({ error: `months must be a whole number from 1 to ${MAX_REPORT_MONTHS}.` })
    .int({ error: `months must be a whole number from 1 to ${MAX_REPORT_MONTHS}.` })
    .min(1, { error: "months must be at least 1." })
    .max(MAX_REPORT_MONTHS, { error: `months must be ${MAX_REPORT_MONTHS} or fewer.` })
    .optional()
    .describe(
      `How many months the report covers, ending with end_month (default 12, at most ${MAX_REPORT_MONTHS}). ` +
        `Over ${CONFIRM_ABOVE_MONTHS} months, the user is asked to confirm the size before anything is built.`,
    ),
  confirm_size: z
    .boolean()
    .optional()
    .describe(
      `Only for a report over ${CONFIRM_ABOVE_MONTHS} months, when an earlier call answered with its size: true once the ` +
        "user has said yes to that size. Never set it without asking the user.",
    ),
  // Step 20: a long report can use a large share of a small plan's monthly
  // credits. The plan check (src/billing/plan-check.ts) then asks the user
  // first; clients without elicitation confirm with this token.
  confirmation_token: confirmationTokenField,
});

// SDK 2.4.0 types a tool handler's answer as a CallToolResult only; it has no
// type for the Tasks extension's CreateTaskResult yet. At run time it passes
// a tools/call answer's resultType through untouched (stampResultType), so
// the task reaches the client as written. This cast is the one place we
// step around the type, and test/tasks.test.ts checks the wire answer.
const asToolAnswer = (task: CreateTaskResult) => task as unknown as CallToolResult;

// registerAppTool (MCP Apps), with the TaskStatus widget (step 14, prompt
// 5): the host shows the report's progress and then the finished report next
// to the chat. The widget follows the run with get_report_status, a tool any
// host lets a widget call, since a widget can't call the Tasks methods.
export function registerGenerateSalesReport(server: McpServer): void {
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate sales report",
      description:
        "Build a sales report for the user's company: 12 months of orders by default (set months for another length, " +
        `up to ${MAX_REPORT_MONTHS}), with totals by month, product and customer and a short summary. It runs in the ` +
        "background for a few seconds to a minute. If the client tracks tasks, this returns a task to follow until it " +
        "finishes with the report. Otherwise it returns a run_id: follow it with get_report_status. Every call starts a " +
        "new report, so don't call it twice for the same period. For a quick look at sales without a saved report, use " +
        "get_sales_summary instead.",
      inputSchema,
      // Writes a new report record and starts
      // a run, changes nothing that exists, two calls are two reports, and
      // only this company's data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
    },
    async ({ end_month, months, confirm_size }, ctx): Promise<CallToolResult> => {
      const tasks = clientSupportsTasks(ctx);
      const begun = await beginSalesReport(
        ctx,
        // With Tasks the user is always asked through the task's form, so a
        // confirm_size from the model can't skip the question.
        { end_month, months, ask: tasks ? "task" : "two-call", confirmSize: confirm_size === true },
        "generate_sales_report",
      );
      if ("error" in begun) return begun.error;

      if ("confirm" in begun) {
        const c = begun.confirm;
        return {
          content: [
            {
              type: "text",
              text:
                `Nothing was started yet. This report covers ${c.months} months (${c.period_start} to ${c.period_end}) and ` +
                `about ${c.orders} orders, so it needs the user's yes first. Ask the user whether to build it. If they ` +
                "say yes, call generate_sales_report again with the same arguments and confirm_size: true.",
            },
          ],
          structuredContent: { needs_confirmation: true, ...c } satisfies ReportSizeToConfirm,
        };
      }

      // The run's row is in Neon before this line, so tasks/get finds the
      // task from the moment the client has its id.
      if (tasks) return asToolAnswer(createdTask(begun.started.run_id, new Date()));
      return startedResult(begun.started);
    },
  ).update({
    // The token must carry stockroom:write (src/auth/scopes.ts), else 403.
    // Set through update() because registerAppTool's config type doesn't
    // list scopeChallenge yet; the SDK reads it the same way.
    scopeChallenge: requireScopes(SCOPES.write),
  });
}
