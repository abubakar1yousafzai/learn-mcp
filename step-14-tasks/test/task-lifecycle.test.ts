import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import { type ConfirmationPayload, REPORT_CONFIRMATION, type ReportParams } from "../src/schemas/reports";
import { workflowInstanceId } from "../src/tenant/names";
import { removeFromCompany, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool, mcpRequest, TASKS_CAPABILITIES } from "./mcp-call";
import { withOwnerDb } from "./owner-db";
import { addMember } from "./tenancy/fixtures";

// A report task's life (step 14, prompt 4): progress, cancellation, and the
// confirmation a report over more than 12 months asks for, with the
// generate_sales_report Workflow really running.

let owner: TestUser; // a seeded company's user
let colleague: TestUser; // a member of the same company
let outsider: TestUser; // a user of another company

const workflow = () => env.SALES_REPORT as Workflow<ReportParams>;

const startTask = async (user: TestUser, args: Record<string, unknown>) => {
  const { result, error } = await mcpRequest(user, "tools/call", { name: "generate_sales_report", arguments: args }, TASKS_CAPABILITIES);
  expect(error, JSON.stringify(error)).toBeUndefined();
  expect(result.resultType, JSON.stringify(result)).toBe("task");
  return result.taskId as string;
};
const getTask = (user: TestUser, taskId: string) => mcpRequest(user, "tasks/get", { taskId }, TASKS_CAPABILITIES);
const cancelTask = (user: TestUser, taskId: string) => mcpRequest(user, "tasks/cancel", { taskId }, TASKS_CAPABILITIES);
const answer = (user: TestUser, taskId: string, response: unknown) =>
  mcpRequest(user, "tasks/update", { taskId, inputResponses: { [REPORT_CONFIRMATION.inputKey]: response } }, TASKS_CAPABILITIES);
const yes = { action: "accept", content: { confirm: true } };

// Polls tasks/get until the task reaches a status, as a client would.
async function waitForStatus(user: TestUser, taskId: string, status: string) {
  for (let i = 0; i < 60; i++) {
    const { result, error } = await getTask(user, taskId);
    expect(error, JSON.stringify(error)).toBeUndefined();
    if (result.status === status) return result;
    expect(["working", "input_required"], JSON.stringify(result)).toContain(result.status); // not finished some other way
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Task ${taskId} never reached ${status}.`);
}

// The report's row, read as the owner (bypasses row-level security), for
// tasks whose user can no longer ask.
async function waitForRow(orgId: string, taskId: string, status: string) {
  for (let i = 0; i < 60; i++) {
    const row = await withOwnerDb(async (db) =>
      (await db.query("select status, reason from sales_reports where org_id = $1 and report_id = $2", [orgId, taskId])).rows[0],
    );
    if (row?.status === status) return row as { status: string; reason: string | null };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Report ${taskId} never reached ${status}.`);
}

const instanceStatus = async (user: TestUser, taskId: string) =>
  (await (await workflow().get(workflowInstanceId(user.orgId, taskId))).status()).status;

beforeAll(async () => {
  owner = await signUpAndGetToken("Laila Lifecycle");
  await withOwnerDb((db) => seedCompany(db, owner.orgId));
  colleague = await addMember("Bilal Colleague", owner);
  outsider = await signUpAndGetToken("Zara Outsider");
});

describe("progress", () => {
  it("counts the period's order lines and orders when the report starts, and finishes with the saved report", async () => {
    const taskId = await startTask(owner, { end_month: "2026-11" });
    const counted = await withOwnerDb(async (db) => {
      const row = (await db.query("select expected_lines, expected_orders from sales_reports where report_id = $1", [taskId])).rows[0];
      const real = (
        await db.query(
          `select count(*)::int as lines, count(distinct o.order_id)::int as orders
             from order_items oi join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
            where oi.org_id = $1 and o.order_date >= '2025-12-01' and o.order_date < '2026-12-01'`,
          [owner.orgId],
        )
      ).rows[0];
      return { row, real };
    });
    expect(counted.row).toEqual({ expected_lines: counted.real.lines, expected_orders: counted.real.orders });

    const done = await waitForStatus(owner, taskId, "completed");
    expect(done.result.structuredContent.report).toMatchObject({ status: "awaiting_approval", expected_orders: counted.real.orders });
    expect(done.result.structuredContent.report.totals.orders).toBe(counted.real.orders);
  });
});

describe("a report over 12 months, with Tasks", () => {
  it("asks for the size through input_required, and builds the report after the starter says yes", async () => {
    const taskId = await startTask(owner, { end_month: "2026-11", months: 24 });
    const waiting = await waitForStatus(owner, taskId, "input_required");
    const form = waiting.inputRequests[REPORT_CONFIRMATION.inputKey];
    expect(form.method).toBe("elicitation/create");
    expect(form.params.message).toMatch(/covers 24 months \(2024-12 to 2026-11\) and about \d+ orders/);
    // The Workflow waits for the answer at wait-for-confirmation. (Its own
    // status says "waiting" when deployed; the local test runtime reports a
    // waiting instance as "running", so the proof here is the report's status.)
    const row = await withOwnerDb(async (db) =>
      (await db.query("select status, current_step from sales_reports where report_id = $1", [taskId])).rows[0],
    );
    expect(row).toEqual({ status: "awaiting_confirmation", current_step: "wait-for-confirmation" });

    // Only the starter can answer: a colleague and another company get "not found".
    for (const user of [colleague, outsider]) {
      const { error } = await answer(user, taskId, yes);
      expect(error?.code).toBe(-32602);
    }
    expect((await getTask(owner, taskId)).result.status).toBe("input_required");

    const ack = await answer(owner, taskId, yes);
    expect(ack.error).toBeUndefined();
    expect(ack.result).toMatchObject({ resultType: "complete" });

    const done = await waitForStatus(owner, taskId, "completed");
    expect(done.result.isError).toBeUndefined();
    expect(done.result.structuredContent.report).toMatchObject({ status: "awaiting_approval", period_start: "2024-12", period_end: "2026-11" });

    // An answer to a task that is no longer waiting is ignored.
    const late = await answer(owner, taskId, { action: "decline" });
    expect(late.error).toBeUndefined();
    expect((await getTask(owner, taskId)).result.status).toBe("completed");
  });

  it("is cancelled with a reason when the starter says no", async () => {
    const taskId = await startTask(owner, { end_month: "2026-11", months: 18 });
    await waitForStatus(owner, taskId, "input_required");
    expect((await answer(owner, taskId, { action: "decline" })).error).toBeUndefined();
    const cancelled = await waitForStatus(owner, taskId, "cancelled");
    expect(cancelled.statusMessage).toBe("Cancelled: you chose not to build this report.");
  });

  it("is cancelled with a clear reason when the starter was removed from the company while it waited", async () => {
    const member = await addMember("Rafay Removed", owner);
    const taskId = await startTask(member, { end_month: "2026-11", months: 24 });
    await waitForStatus(member, taskId, "input_required");
    await removeFromCompany(member);

    // A removed user can't reach /mcp at all, so this answer stands for one
    // that was on its way: the run checks membership when it uses it.
    const payload: ConfirmationPayload = { orgId: member.orgId, userId: member.userId, requestId: "late-answer", confirmed: true };
    await (await workflow().get(workflowInstanceId(member.orgId, taskId))).sendEvent({ type: REPORT_CONFIRMATION.eventType, payload });

    const row = await waitForRow(member.orgId, taskId, "cancelled");
    expect(row.reason).toBe("Cancelled: the person who started this report is no longer a member of the company.");
  });

  it("refuses an answer that isn't the starter's, even sent straight to the run", async () => {
    const taskId = await startTask(owner, { end_month: "2026-11", months: 24 });
    await waitForStatus(owner, taskId, "input_required");
    const payload: ConfirmationPayload = { orgId: owner.orgId, userId: colleague.userId, requestId: "not-theirs", confirmed: true };
    await (await workflow().get(workflowInstanceId(owner.orgId, taskId))).sendEvent({ type: REPORT_CONFIRMATION.eventType, payload });
    const cancelled = await waitForStatus(owner, taskId, "cancelled");
    expect(cancelled.statusMessage).toBe("Cancelled: the answer did not come from the person who started this report.");
  });

  it("is cancelled when nobody answers in time", async () => {
    await using introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait-for-confirmation" });
    });
    const taskId = await startTask(owner, { end_month: "2026-11", months: 24 });
    const cancelled = await waitForStatus(owner, taskId, "cancelled");
    expect(cancelled.statusMessage).toBe(`Cancelled: nobody confirmed this report's size within ${REPORT_CONFIRMATION.timeout}. Nothing was built.`);
  });
});

describe("cancelling a task", () => {
  it("cancels the starter's open task and terminates its Workflow run", async () => {
    // A large report, so it is surely still open (waiting) when cancelled.
    const taskId = await startTask(owner, { end_month: "2026-11", months: 24 });
    await waitForStatus(owner, taskId, "input_required");

    // Not anyone else's to cancel: the same "not found" as a made-up id.
    const never = await cancelTask(owner, crypto.randomUUID());
    expect(never.error?.code).toBe(-32602);
    for (const user of [colleague, outsider]) {
      expect((await cancelTask(user, taskId)).error).toEqual(never.error);
    }
    // Their attempts stopped nothing: the run is not terminated, and the
    // starter's task still waits for its answer.
    expect(await instanceStatus(owner, taskId)).not.toBe("terminated");
    expect((await getTask(owner, taskId)).result.status).toBe("input_required");

    const ack = await cancelTask(owner, taskId);
    expect(ack.error, JSON.stringify(ack.error)).toBeUndefined();
    const cancelled = await getTask(owner, taskId);
    expect(cancelled.result).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by you. Nothing more was built." });
    expect(await instanceStatus(owner, taskId)).toBe("terminated");

    // Final: cancelling again says it already finished.
    const again = await cancelTask(owner, taskId);
    expect(again.error?.code).toBe(-32602);
    expect(again.error?.message).toContain("already finished (cancelled)");
  });

  it("refuses to cancel a completed task", async () => {
    const taskId = await startTask(owner, { end_month: "2026-10" });
    await waitForStatus(owner, taskId, "completed");
    const { error } = await cancelTask(owner, taskId);
    expect(error?.code).toBe(-32602);
    expect(error?.message).toContain("already finished (awaiting_approval)");
  });

  it("refuses tasks/cancel and tasks/update from a client that didn't declare the extension", async () => {
    const taskId = await startTask(owner, { end_month: "2026-11", months: 24 });
    expect((await mcpRequest(owner, "tasks/cancel", { taskId })).error?.code).toBe(-32021);
    expect((await mcpRequest(owner, "tasks/update", { taskId, inputResponses: {} })).error?.code).toBe(-32021);
    await cancelTask(owner, taskId); // tidy up
  });
});

describe("a report over 12 months, without Tasks", () => {
  it("answers with the size and starts nothing, then starts it when the call says the user confirmed", async () => {
    const count = () =>
      withOwnerDb(async (db) => (await db.query("select count(*)::int as n from sales_reports where org_id = $1", [owner.orgId])).rows[0].n);
    const before = await count();

    const first = await callTool(owner, "generate_sales_report", { end_month: "2026-11", months: 24 });
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({ needs_confirmation: true, months: 24, period_start: "2024-12", period_end: "2026-11" });
    expect(first.content[0].text).toContain("confirm_size: true");
    expect(await count()).toBe(before);

    const second = await callTool(owner, "generate_sales_report", { end_month: "2026-11", months: 24, confirm_size: true });
    expect(second.isError, JSON.stringify(second)).not.toBe(true);
    expect(second.structuredContent).toMatchObject({ status: "running", period_start: "2024-12", period_end: "2026-11" });
    expect(await count()).toBe(before + 1);
  });

  it("keeps asking through the task when a client with Tasks passes confirm_size", async () => {
    const taskId = await startTask(owner, { end_month: "2026-11", months: 24, confirm_size: true });
    await waitForStatus(owner, taskId, "input_required");
    await cancelTask(owner, taskId); // tidy up
  });
});
