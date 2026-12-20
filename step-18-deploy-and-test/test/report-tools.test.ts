import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { lastWholeMonth, periodEnding } from "../src/reports/runs";
import type { ReportParams } from "../src/schemas/reports";
import { workflowInstanceId } from "../src/tenant/names";
import { setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";
import { addMember } from "./tenancy/fixtures";

// generate_sales_report (as a client without Tasks sees it: a run_id) and
// get_report_status (step 13, prompt 4; start_sales_report until step 17), with the
// generate_sales_report Workflow really running in the Workers runtime.

let admin: TestUser; // a seeded company's admin
let colleague: TestUser; // a member of the same company

// Calls get_report_status until the run has done its work, as a model would.
async function waitForReport(user: TestUser, runId: string) {
  for (let i = 0; i < 60; i++) {
    const result = await callTool(user, "get_report_status", { run_id: runId });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    if (result.structuredContent.report.finished) return result;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Report ${runId} did not finish in time.`);
}

const ordersIn = (orgId: string, periodStart: string, periodEnd: string) =>
  withOwnerDb(async (db) =>
    (
      await db.query<{ n: number }>(
        "select count(*)::int as n from orders where org_id = $1 and order_date >= $2 and order_date < $3",
        [orgId, periodStart, periodEnd],
      )
    ).rows[0]!.n,
  );

beforeAll(async () => {
  admin = await signUpAndGetToken("Sana Starter");
  await withOwnerDb((db) => seedCompany(db, admin.orgId));
  colleague = await addMember("Kamran Colleague", admin);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("periodEnding and lastWholeMonth", () => {
  it("gives the 12 months ending with a month, across a year end", () => {
    expect(periodEnding("2026-11")).toEqual({ periodStart: "2025-12-01", periodEnd: "2026-12-01" });
    expect(periodEnding("2026-12")).toEqual({ periodStart: "2026-01-01", periodEnd: "2027-01-01" });
    expect(lastWholeMonth(new Date("2026-12-11T10:00:00Z"))).toBe("2026-11");
    expect(lastWholeMonth(new Date("2027-01-01T00:00:00Z"))).toBe("2026-12");
  });
});

describe("generate_sales_report", () => {
  it("answers at once with a run id, and the report is built in the background", async () => {
    const started = await callTool(admin, "generate_sales_report", { end_month: "2026-11" });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    expect(started.structuredContent).toMatchObject({ status: "running", period_start: "2025-12", period_end: "2026-11" });
    expect(started.content[0].text).toContain("get_report_status");
    const runId: string = started.structuredContent.run_id;

    const done = await waitForReport(admin, runId);
    const report = done.structuredContent.report;
    expect(report).toMatchObject({ run_id: runId, status: "awaiting_approval", finished: true, current_step: null, error: null });
    expect(report.totals.orders).toBe(await ordersIn(admin.orgId, "2025-12-01", "2026-12-01"));
    expect(report.totals.orders).toBeGreaterThan(0);
    expect(report.totals.top_products).toHaveLength(3);
    expect(report.totals.top_customers).toHaveLength(3);
    expect(report.summary).toContain(`${report.totals.orders} orders`);
    expect(done.content[0].text).toMatch(/waiting for a company admin to approve it/);
  });

  it("passes the tenant envelope, a company-scoped instance id and the period as the Workflow's params", async () => {
    const spy = vi.spyOn(env.SALES_REPORT, "create"); // still creates the run
    const started = await callTool(colleague, "generate_sales_report", { end_month: "2026-06" });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const runId: string = started.structuredContent.run_id;

    expect(spy).toHaveBeenCalledTimes(1);
    const { id, params } = spy.mock.calls[0]![0] as { id: string; params: ReportParams };
    expect(id).toBe(workflowInstanceId(admin.orgId, runId));
    // Exactly the envelope: company, user and request. No role: the
    // Workflow reads the member's role again itself.
    expect(Object.keys(params.tenant).sort()).toEqual(["orgId", "requestId", "userId"]);
    expect(params).toMatchObject({
      tenant: { orgId: admin.orgId, userId: colleague.userId },
      reportId: runId,
      periodStart: "2025-07-01",
      periodEnd: "2026-07-01",
    });
    // Any member may start one, and it runs to the end.
    expect((await waitForReport(colleague, runId)).structuredContent.report.status).toBe("awaiting_approval");
  });

  it("covers the 12 months up to last month when no end_month is given", async () => {
    const spy = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as WorkflowInstance);
    const started = await callTool(admin, "generate_sales_report", {});
    expect(started.structuredContent.period_end).toBe(lastWholeMonth());
    const { params } = spy.mock.calls[0]![0] as { params: ReportParams };
    expect(params).toMatchObject(periodEnding(lastWholeMonth()));
  });

  it("refuses a month that isn't over yet, and a badly written one", async () => {
    const spy = vi.spyOn(env.SALES_REPORT, "create");
    const future = await callTool(admin, "generate_sales_report", { end_month: "2999-01" });
    expect(future.isError).toBe(true);
    expect(future.content[0].text).toMatch(/is not over yet/);
    const bad = await callTool(admin, "generate_sales_report", { end_month: "November" });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad)).toMatch(/end_month must look like 2026-11/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("says so when the run can't be created, and records the report as failed", async () => {
    vi.spyOn(env.SALES_REPORT, "create").mockRejectedValue(new Error("Workflows unavailable"));
    const listedBefore = (await callTool(admin, "get_report_status", {})).structuredContent.recent.length;
    const result = await callTool(admin, "generate_sales_report", { end_month: "2026-11" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/could not be started just now, and nothing was done/);

    const recent = (await callTool(admin, "get_report_status", {})).structuredContent.recent;
    expect(recent.length).toBe(Math.min(listedBefore + 1, 5));
    expect(recent[0]).toMatchObject({ status: "failed", finished: true, error: "The report could not be started. Nothing was done." });
  });
});

describe("get_report_status", () => {
  it("shows the run's own error when it stopped in Workflows", async () => {
    // A run Neon still shows as running, whose instance errored: params the
    // Workflow refuses (no requestId), so it fails before its first step.
    const runId = crypto.randomUUID();
    await withOwnerDb((db) =>
      db.query(
        `insert into sales_reports (org_id, report_id, user_id, period_start, period_end, current_step)
         values ($1, $2, $3, '2025-12-01', '2026-12-01', 'starting')`,
        [admin.orgId, runId, admin.userId],
      ),
    );
    const id = workflowInstanceId(admin.orgId, runId);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT as Workflow, id);
    await env.SALES_REPORT.create({ id, params: { tenant: { orgId: admin.orgId, userId: admin.userId }, reportId: runId } });
    await instance.waitForStatus("errored");

    const result = await callTool(admin, "get_report_status", { run_id: runId });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent.report).toMatchObject({ status: "running", finished: true });
    expect(result.structuredContent.report.error).toMatch(/^The run stopped at step starting \(/);
    expect(result.content[0].text).toMatch(/stopped/);
  });

  it("shows a user only their own reports, even within their company", async () => {
    const spy = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as WorkflowInstance);
    const mine = (await callTool(admin, "generate_sales_report", {})).structuredContent.run_id;
    spy.mockRestore();

    // The colleague, same company: the same answer as an id that never existed.
    const guessed = await callTool(colleague, "get_report_status", { run_id: mine });
    const unknown = await callTool(colleague, "get_report_status", { run_id: crypto.randomUUID() });
    expect(guessed.isError).toBe(true);
    expect(guessed.content[0].text.replace(mine, "ID")).toBe(unknown.content[0].text.replace(/[0-9a-f-]{36}/, "ID"));
    // It points an admin who was asked to approve it to approve_report,
    // which a model checking the status first would otherwise never reach.
    expect(guessed.content[0].text).toMatch(/call approve_report with this run_id instead/);
    const listed = await callTool(colleague, "get_report_status", {});
    expect(JSON.stringify(listed)).not.toContain(mine);
    // The admin sees it in their own list.
    expect(JSON.stringify(await callTool(admin, "get_report_status", {}))).toContain(mine);
  });

  it("explains a run id that isn't one", async () => {
    const result = await callTool(admin, "get_report_status", { run_id: "my last report" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/run_id must be the id generate_sales_report returned/);
  });
});

describe("approve_report", () => {
  let approver: TestUser; // a second admin of the same company

  beforeAll(async () => {
    approver = await addMember("Anwar Approver", admin);
    await setRole(approver, "admin");
  });

  // Calls get_report_status until the report reaches a status.
  async function waitForStatus(user: TestUser, runId: string, status: string) {
    for (let i = 0; i < 60; i++) {
      const result = await callTool(user, "get_report_status", { run_id: runId });
      if (result.structuredContent?.report?.status === status) return result;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Report ${runId} did not reach ${status} in time.`);
  }

  // Starts a report and waits until it is ready for approval.
  async function readyReport(user: TestUser): Promise<string> {
    const started = await callTool(user, "generate_sales_report", { end_month: "2026-11" });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const runId: string = started.structuredContent.run_id;
    expect((await waitForReport(user, runId)).structuredContent.report.status).toBe("awaiting_approval");
    return runId;
  }

  it("lets any admin approve a member's report, which is then published once", async () => {
    const runId = await readyReport(colleague);
    const approved = await callTool(admin, "approve_report", { run_id: runId });
    expect(approved.isError, JSON.stringify(approved)).not.toBe(true);
    expect(approved.structuredContent).toEqual({ run_id: runId, status: "approval_sent" });

    await waitForStatus(colleague, runId, "published");
    const row = await withOwnerDb(async (db) =>
      (await db.query<{ approved_by: string }>("select approved_by from sales_reports where report_id = $1", [runId])).rows[0],
    );
    expect(row?.approved_by).toBe(admin.userId);

    // Approving again does no harm.
    const again = await callTool(approver, "approve_report", { run_id: runId });
    expect(again.structuredContent).toEqual({ run_id: runId, status: "already_published" });
  });

  it("doesn't let an admin approve their own report, but another admin can", async () => {
    const runId = await readyReport(admin);
    const own = await callTool(admin, "approve_report", { run_id: runId });
    expect(own.isError).toBe(true);
    expect(own.content[0].text).toMatch(/a different company admin must approve it/);

    const other = await callTool(approver, "approve_report", { run_id: runId });
    expect(other.isError, JSON.stringify(other)).not.toBe(true);
    await waitForStatus(admin, runId, "published");
  });

  it("refuses a member, without touching the run", async () => {
    const spy = vi.spyOn(env.SALES_REPORT, "get");
    const result = await callTool(colleague, "approve_report", { run_id: "00000000-0000-4000-8000-000000000000" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins can approve sales reports/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("says when a report is still being built, or doesn't exist", async () => {
    const runId = crypto.randomUUID();
    await withOwnerDb((db) =>
      db.query(
        "insert into sales_reports (org_id, report_id, user_id, period_start, period_end, status) values ($1, $2, $3, '2025-12-01', '2026-12-01', 'running')",
        [admin.orgId, runId, colleague.userId],
      ),
    );
    const building = await callTool(admin, "approve_report", { run_id: runId });
    expect(building.isError).toBe(true);
    expect(building.content[0].text).toMatch(/is still being built/);

    const unknown = await callTool(admin, "approve_report", { run_id: crypto.randomUUID() });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/No sales report .* was found in your company/);
  });
});
