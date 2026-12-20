import { detailText, progressOf, sizeOf } from "../reports/text";
import { REPORT_CONFIRMATION, type ReportDetail, type ReportStatusResult } from "../schemas/reports";
import {
  type CreateTaskResult,
  type DetailedTask,
  type TaskInputRequest,
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
  type TaskToolResult,
} from "../schemas/tasks";

// A sales report run seen as an MCP task (step 14). Pure functions, no I/O:
// the run is read by src/reports/runs.ts (Neon first, then the Workflow
// instance), and this only says what that state means as a task.
//
//   report (Neon + Workflow)                    task
//   running, run still going                    working, with progress by page
//   awaiting_confirmation (step 14)             input_required, with a form
//                                               stating the size
//   cancelled (step 14)                         cancelled, with the reason
//   awaiting_approval                           completed: the report is built
//   published                                   completed
//   refused / expired / failed                  completed, isError: true
//   running, but the run errored or was ended   completed, isError: true
//
// Why awaiting_approval is completed: the task is "build the report", and
// that is done. Publishing it is a company admin's separate job
// (approve_report), which may take up to 7 days; keeping the task working
// for that would have the client poll for a week.
//
// Why a failed report is completed and not failed: in the Tasks extension,
// failed is only for a JSON-RPC error while running. A tool that ran and
// reports a problem is completed, with isError: true in its result, the same
// as a plain tool call would answer.

const base = (runId: string, createdAt: string, lastUpdatedAt: string) => ({
  taskId: runId,
  createdAt,
  lastUpdatedAt,
  ttlMs: TASK_TTL_MS,
  pollIntervalMs: TASK_POLL_INTERVAL_MS,
});

// What generate_sales_report answers the moment a run is started. The run's
// row is already in Neon, so tasks/get finds the task from this moment on,
// as the extension requires.
export function createdTask(runId: string, now: Date): CreateTaskResult {
  const at = now.toISOString();
  return {
    resultType: "task",
    ...base(runId, at, at),
    status: "working",
    statusMessage: "Starting the sales report.",
  };
}

function resultOf(detail: ReportDetail, isError: boolean): TaskToolResult {
  let text = detailText(detail);
  if (detail.status === "awaiting_approval") {
    text += "\nIt is not published yet: a company admin other than you approves it with approve_report.";
  }
  // The same shape get_report_status answers, so a client sees one report
  // shape whichever way it asked.
  const structuredContent: ReportStatusResult = { report: detail, recent: [] };
  return {
    content: [{ type: "text", text }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

// What tasks/get answers for a run the caller owns.
export function taskFromReport(detail: ReportDetail): DetailedTask {
  const task = base(detail.run_id, detail.created_at, detail.updated_at);

  if (detail.status === "running" && !detail.finished) {
    return {
      ...task,
      status: "working",
      statusMessage: progressOf(detail) ?? "Starting the sales report.",
    };
  }

  if (detail.status === "awaiting_confirmation" && !detail.finished) {
    return {
      ...task,
      status: "input_required",
      statusMessage: "Waiting for you to confirm the report's size.",
      inputRequests: { [REPORT_CONFIRMATION.inputKey]: confirmationForm(detail) },
    };
  }

  if (detail.status === "cancelled") {
    return { ...task, status: "cancelled", statusMessage: detail.error ?? "The sales report was cancelled." };
  }

  // Still open in Neon (running or awaiting_confirmation) but finished: the
  // Workflow run itself stopped (its retries ran out, or it was ended in the
  // dashboard).
  const isError = ["running", "awaiting_confirmation", "refused", "expired", "failed"].includes(detail.status);
  return {
    ...task,
    status: "completed",
    statusMessage: isError ? "The sales report did not finish." : "The sales report is ready.",
    result: resultOf(detail, isError),
  };
}

// The one question a large report asks before it reads anything. The client
// shows it as a form, and sends the answer back with tasks/update under the
// same key.
export function confirmationForm(detail: ReportDetail): TaskInputRequest {
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `${sizeOf(detail)} Reports over 12 months take longer to build. Build it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Build this report", description: "Yes to build it, no to cancel it." },
        },
        required: ["confirm"],
      },
    },
  };
}
