import {
  MissingRequiredClientCapabilityError,
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { errorForLog } from "../db/log-error";
import { answerReportConfirmation, cancelReportRun, reportRunStatus } from "../reports/runs";
import { REPORT_CONFIRMATION } from "../schemas/reports";
import {
  type DetailedTask,
  elicitAnswerSchema,
  TASKS_EXTENSION_ID,
  taskIdParamsSchema,
} from "../schemas/tasks";
import { clientSupportsTasks } from "./client";
import { taskFromReport } from "./status";

// The MCP Tasks extension (io.modelcontextprotocol/tasks), step 14.
//
// SDK v2 (2.4.0) has no TasksExtension helper like its SkillsExtension, so
// this file does what one would: it declares the capability (server/discover
// then shows it) and answers tasks/get, tasks/cancel and tasks/update. The
// SDK lets an extension register the names the 2026-07-28 spec took out of
// the core (tasks/get, tasks/cancel) when they come with their own params
// schema; tasks/update is new, so it is an ordinary custom method.
//
// Not registered, on purpose:
//   tasks/list    not part of the extension: without a safe way to scope it,
//                 a list could show one user's tasks to another.
//   tasks/result  removed: a finished task's result comes with tasks/get.
// For both, the SDK answers -32601 (method not found).
//
// Each task is one sales report run (src/reports/): the task id is the run
// id, and the Workflow instance is named from the caller's own company
// (tenantWorkflowId). So the stateless Worker keeps nothing about tasks in
// memory: any copy of it can answer for any task, from Neon and Workflows.

// The same words for every id the caller may not see: another company's,
// a colleague's, a malformed one and one that never existed. -32602 is the
// code the extension gives for a task that can't be found.
const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Every task method refuses a client that didn't declare the extension, with
// -32021 (missing required client capability), as the extension requires.
function requireTasks(ctx: ServerContext): void {
  if (!clientSupportsTasks(ctx)) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
  }
}

const unavailable = (event: string, error: unknown) => {
  console.error(JSON.stringify({ event, error: errorForLog(error) }));
  return new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be reached just now. Try again in a few seconds.");
};

export function registerTasks(server: McpServer): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

  server.server.setRequestHandler("tasks/get", { params: taskIdParamsSchema }, async ({ taskId }, ctx): Promise<DetailedTask> => {
    requireTasks(ctx);
    if (!UUID.test(taskId)) throw notFound();

    // reportRunStatus finds the run in Neon by company (from the verified
    // token, row-level security on) AND user, and only then asks Workflows
    // how the run stands. Nothing here reads a company from the request.
    let report;
    try {
      report = await reportRunStatus(ctx, taskId);
    } catch (error) {
      console.error(JSON.stringify({ event: "task_get_error", error: errorForLog(error) }));
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be read just now. Try again in a few seconds.");
    }
    if (!report) throw notFound();
    return taskFromReport(report);
  });

  // tasks/cancel: the caller's own report, still going, is cancelled and its
  // Workflow instance terminated. Cancelling is cooperative in the extension:
  // the answer is an empty ack, and tasks/get then shows the task cancelled.
  server.server.setRequestHandler("tasks/cancel", { params: taskIdParamsSchema }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    if (!UUID.test(taskId)) throw notFound();
    let result;
    try {
      result = await cancelReportRun(ctx, taskId);
    } catch (error) {
      throw unavailable("task_cancel_error", error);
    }
    if (result.kind === "not_found") throw notFound();
    if (result.kind === "finished") {
      // A finished task never changes again: say so rather than pretend.
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Cannot cancel task: it has already finished (${result.status}).`);
    }
    return {};
  });

  // tasks/update: the user's answer to the confirmation form of a large
  // report. Only the person who started the report can answer: the report is
  // looked up by the company AND the user from the verified token, and the
  // run checks both again, and that the user is still a member, before it
  // acts on the answer.
  //
  // Where the answers are: the SDK treats inputResponses as a retry field
  // (the same name the multi round-trip pattern uses), lifts it out of the
  // params before the handler runs, and hands it over as
  // ctx.mcpReq.inputResponses, keeping only bare answers (an ElicitResult,
  // not one wrapped in {method, result}). So the params here are just the
  // task id.
  server.server.setRequestHandler("tasks/update", { params: taskIdParamsSchema }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    if (!UUID.test(taskId)) throw notFound();

    const raw = ctx.mcpReq.inputResponses?.[REPORT_CONFIRMATION.inputKey];
    // An answer to anything else is ignored, as the extension says. Still
    // check the task is the caller's, so the answer never differs between
    // someone else's task and one that doesn't exist.
    const answer = raw === undefined ? null : elicitAnswerSchema.safeParse(raw);
    if (answer !== null && !answer.success) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to ${REPORT_CONFIRMATION.inputKey} must be an elicitation result.`);
    }
    // Only an explicit yes builds the report; decline, cancel or a missing
    // value cancels it.
    const confirmed = answer?.data.action === "accept" && answer.data.content?.confirm === true;

    let result;
    try {
      result = answer === null ? await reportRunStatus(ctx, taskId) : await answerReportConfirmation(ctx, taskId, confirmed);
    } catch (error) {
      throw unavailable("task_update_error", error);
    }
    if (result === undefined || (typeof result === "object" && "kind" in result && result.kind === "not_found")) throw notFound();
    // "not_waiting": already answered or no longer waiting. Ignored, as a
    // repeat answer must be; tasks/get shows where the task stands.
    return {};
  });
}
