import { MissingRequiredClientCapabilityError, type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { errorForLog } from "../db/log-error";
import { reportRunStatus } from "../reports/runs";
import { type DetailedTask, TASKS_EXTENSION_ID, taskIdParamsSchema } from "../schemas/tasks";
import { clientSupportsTasks } from "./client";
import { taskFromReport } from "./status";

// The MCP Tasks extension (io.modelcontextprotocol/tasks), step 14.
//
// SDK v2 (2.4.0) has no TasksExtension helper like its SkillsExtension, so
// this file does what one would: it declares the capability (server/discover
// then shows it) and answers tasks/get. The SDK lets an extension register
// the names the 2026-07-28 spec took out of the core (tasks/get,
// tasks/cancel) when they come with their own params schema.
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

export function registerTasks(server: McpServer): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

  server.server.setRequestHandler("tasks/get", { params: taskIdParamsSchema }, async ({ taskId }, ctx): Promise<DetailedTask> => {
    // A client that didn't declare the extension gets -32021 (missing
    // required client capability), as the extension requires.
    if (!clientSupportsTasks(ctx)) {
      throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
    }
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
}
