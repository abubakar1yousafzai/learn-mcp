import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import type { ReportDetail } from "../src/schemas/reports";
import { REPORT_CONFIRMATION } from "../src/schemas/reports";
import { TASK_POLL_INTERVAL_MS, TASK_TTL_MS } from "../src/schemas/tasks";
import { taskFromReport } from "../src/tasks/status";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool, mcpRequest, TASKS_CAPABILITIES } from "./mcp-call";
import { withOwnerDb } from "./owner-db";
import { addMember } from "./tenancy/fixtures";

// generate_sales_report as an MCP task (step 14, prompt 3): the task handle,
// tasks/get, who may read a task, and the fallback for clients without the
// Tasks extension. The generate_sales_report Workflow really runs.

const EXTENSION = "io.modelcontextprotocol/tasks";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let owner: TestUser; // a seeded company's user, who starts the reports
let colleague: TestUser; // a member of the same company
let outsider: TestUser; // a user of another company

const getTask = (user: TestUser, taskId: string, capabilities: Record<string, unknown> = TASKS_CAPABILITIES) =>
  mcpRequest(user, "tasks/get", { taskId }, capabilities);

const startTask = (user: TestUser, args: Record<string, unknown> = { end_month: "2026-11" }) =>
  mcpRequest(user, "tools/call", { name: "generate_sales_report", arguments: args }, TASKS_CAPABILITIES);

// Polls tasks/get until the task is no longer working, as a client would.
async function waitForTask(user: TestUser, taskId: string) {
  for (let i = 0; i < 60; i++) {
    const { result, error } = await getTask(user, taskId);
    expect(error, JSON.stringify(error)).toBeUndefined();
    if (result.status !== "working") return result;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Task ${taskId} did not finish in time.`);
}

beforeAll(async () => {
  owner = await signUpAndGetToken("Tariq Tasks");
  await withOwnerDb((db) => seedCompany(db, owner.orgId));
  colleague = await addMember("Hina Colleague", owner);
  outsider = await signUpAndGetToken("Omar Outsider");
});

// ---- the mapping, without I/O ----------------------------------------------------

const detail = (over: Partial<ReportDetail>): ReportDetail => ({
  run_id: "0b9c6d1e-1111-4222-8333-444455556666",
  status: "running",
  finished: false,
  current_step: "read-orders-page-1",
  period_start: "2025-12",
  period_end: "2026-11",
  error: null,
  expected_lines: 1200, // 3 pages of 500
  expected_orders: 130,
  created_at: "2026-12-12T10:00:00.000Z",
  updated_at: "2026-12-12T10:00:05.000Z",
  summary: null,
  totals: null,
  ...over,
});

describe("taskFromReport", () => {
  it("is working while the run is going, with progress by page as the message and no result", () => {
    const task = taskFromReport(detail({}));
    expect(task).toMatchObject({
      taskId: "0b9c6d1e-1111-4222-8333-444455556666",
      status: "working",
      createdAt: "2026-12-12T10:00:00.000Z",
      lastUpdatedAt: "2026-12-12T10:00:05.000Z",
      ttlMs: TASK_TTL_MS,
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
    });
    expect(task.statusMessage).toBe("Reading orders: page 1 of 3.");
    expect(task.result).toBeUndefined();
  });

  it("is completed once the report is saved and waits for approval, with the report as the result", () => {
    const task = taskFromReport(detail({ status: "awaiting_approval", finished: true, current_step: null, summary: "12 orders." }));
    expect(task.status).toBe("completed");
    expect(task.result?.isError).toBeUndefined();
    expect(task.result?.structuredContent).toMatchObject({ report: { status: "awaiting_approval" }, recent: [] });
    expect(task.result?.content[0]?.text).toContain("approve_report");
  });

  it("is completed for a published report", () => {
    const task = taskFromReport(detail({ status: "published", finished: true, current_step: null }));
    expect(task.status).toBe("completed");
    expect(task.result?.isError).toBeUndefined();
  });

  it.each(["refused", "expired", "failed"] as const)("is completed with isError for a %s report, never failed", (status) => {
    const task = taskFromReport(detail({ status, finished: true, current_step: null, error: "Why it stopped." }));
    expect(task.status).toBe("completed");
    expect(task.result?.isError).toBe(true);
    expect(task.result?.content[0]?.text).toContain("Why it stopped.");
  });

  it("is input_required while a large report waits, with a form that states the size", () => {
    const task = taskFromReport(
      detail({ status: "awaiting_confirmation", current_step: "wait-for-confirmation", period_start: "2024-12", period_end: "2026-11" }),
    );
    expect(task.status).toBe("input_required");
    expect(task.result).toBeUndefined();
    const form = task.inputRequests?.[REPORT_CONFIRMATION.inputKey];
    expect(form?.method).toBe("elicitation/create");
    expect(form?.params.mode).toBe("form");
    expect(form?.params.message).toContain("24 months (2024-12 to 2026-11) and about 130 orders");
    expect(form?.params.requestedSchema).toMatchObject({ type: "object", required: ["confirm"], properties: { confirm: { type: "boolean" } } });
  });

  it("is cancelled with the reason as the message", () => {
    const task = taskFromReport(detail({ status: "cancelled", finished: true, current_step: null, error: "Cancelled by you." }));
    expect(task.status).toBe("cancelled");
    expect(task.statusMessage).toBe("Cancelled by you.");
    expect(task.result).toBeUndefined();
  });

  it("is completed with isError when Neon says running but the run itself stopped", () => {
    const task = taskFromReport(detail({ finished: true, error: "The run stopped at step read-orders-page-1." }));
    expect(task.status).toBe("completed");
    expect(task.result?.isError).toBe(true);
  });
});

// ---- through /mcp ----------------------------------------------------------------

describe("the tasks extension", () => {
  it("is declared in the server's capabilities", async () => {
    const { result } = await mcpRequest(owner, "server/discover", {});
    expect(result.capabilities.extensions?.[EXTENSION]).toEqual({});
  });

  it("does not offer tasks/list or tasks/result", async () => {
    for (const method of ["tasks/list", "tasks/result"]) {
      const { error } = await mcpRequest(owner, method, {}, TASKS_CAPABILITIES);
      expect(error?.code, method).toBe(-32601);
    }
  });
});

describe("generate_sales_report for a client with Tasks", () => {
  it("answers at once with a task handle that tasks/get already knows, then finishes with the report", async () => {
    const { result: created, error } = await startTask(owner);
    expect(error, JSON.stringify(error)).toBeUndefined();
    expect(created).toMatchObject({ resultType: "task", status: "working", ttlMs: TASK_TTL_MS, pollIntervalMs: TASK_POLL_INTERVAL_MS });
    expect(created.taskId).toMatch(UUID);
    // A task handle, not a tool result. The SDK adds an empty content list
    // to every tool answer without one (normalizeContentlessToolResult), so
    // that may be there, but nothing else a tool result carries.
    expect(created.content ?? []).toEqual([]);
    expect(created.structuredContent).toBeUndefined();
    expect(created.isError).toBeUndefined();

    // The task id is the run id: the run's row is the caller's, in Neon.
    const row = await withOwnerDb(async (db) =>
      (await db.query("select org_id, user_id from sales_reports where report_id = $1", [created.taskId])).rows[0],
    );
    expect(row).toEqual({ org_id: owner.orgId, user_id: owner.userId });

    // Found from the very first moment, as the extension requires.
    const first = await getTask(owner, created.taskId);
    expect(first.error).toBeUndefined();
    expect(first.result.taskId).toBe(created.taskId);

    const done = await waitForTask(owner, created.taskId);
    expect(done.status).toBe("completed");
    expect(done.result.isError).toBeUndefined();
    expect(done.result.structuredContent.report).toMatchObject({ run_id: created.taskId, status: "awaiting_approval", finished: true });
    expect(done.result.structuredContent.report.totals.orders).toBeGreaterThan(0);
    expect(done.result.content[0].text).toContain("approve_report");

    // The same run, read the step 13 way, says the same.
    const plain = await callTool(owner, "get_report_status", { run_id: created.taskId });
    expect(plain.structuredContent.report).toEqual(done.result.structuredContent.report);
  });

  it("answers a bad period with a plain tool error, not a task", async () => {
    const { result } = await startTask(owner, { end_month: "2999-01" });
    expect(result.resultType).not.toBe("task");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not over yet");
  });
});

describe("generate_sales_report for a client without Tasks", () => {
  it("never answers with a task, and gives the run_id to follow with get_report_status", async () => {
    const started = await callTool(owner, "generate_sales_report", { end_month: "2026-10" });
    expect(started.resultType).not.toBe("task");
    expect(started.taskId).toBeUndefined();
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    expect(started.structuredContent).toMatchObject({ status: "running", period_start: "2025-11", period_end: "2026-10" });
    expect(started.content[0].text).toContain("get_report_status");

    const status = await callTool(owner, "get_report_status", { run_id: started.structuredContent.run_id });
    expect(status.isError).not.toBe(true);
    expect(status.structuredContent.report.run_id).toBe(started.structuredContent.run_id);
  });

  it("start_sales_report is gone (step 17): one tool starts every report", async () => {
    const listed = await mcpRequest(owner, "tools/list", {});
    const names = listed.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("generate_sales_report");
    expect(names).not.toContain("start_sales_report");
    const called = await mcpRequest(owner, "tools/call", { name: "start_sales_report", arguments: {} });
    expect(called.error ?? called.result?.isError, JSON.stringify(called)).toBeTruthy();
  });
});

describe("who may read a task", () => {
  let taskId: string;
  beforeAll(async () => {
    taskId = (await startTask(owner)).result.taskId;
  });

  it("refuses tasks/get from a client that didn't declare the extension, with -32021", async () => {
    const { error } = await getTask(owner, taskId, {});
    expect(error?.code).toBe(-32021);
  });

  it("gives another company's user, a colleague, a made-up id and a malformed id the same not-found answer", async () => {
    const never = await getTask(owner, crypto.randomUUID());
    expect(never.error?.code).toBe(-32602);
    for (const [who, user, id] of [
      ["another company", outsider, taskId],
      ["a colleague", colleague, taskId],
      ["a malformed id", owner, "not-a-task"],
    ] as const) {
      const { result, error } = await getTask(user, id);
      expect(result, who).toBeUndefined();
      expect(error, who).toEqual(never.error);
    }
  });
});
