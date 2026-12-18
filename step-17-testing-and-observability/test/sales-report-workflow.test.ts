import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import { finishReport, readOrdersPage, saveReport, startReport } from "../src/reports/store";
import { computeTotals, monthsBetween } from "../src/reports/totals";
import {
  type ApprovalPayload,
  type OrderLine,
  REPORT_APPROVAL,
  type ReportOutcome,
  type ReportParams,
  type ReportTotals,
} from "../src/schemas/reports";
import { workflowInstanceId } from "../src/tenant/names";
import { removeFromCompany, setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";
import { addMember } from "./tenancy/fixtures";

// The generate_sales_report Workflow (step 13, prompts 3 and 5), run for
// real in the Workers runtime against this run's Neon branch. These tests
// start runs on the binding themselves, with params built the way
// generate_sales_report builds them, and send the approval the way
// approve_report does (instance.sendEvent), or mock it.

// The seed data runs from 2025-12 to 2026-11: twelve whole months.
const PERIOD = { periodStart: "2025-12-01", periodEnd: "2026-12-01" };

// The SALES_REPORT binding, typed with this Workflow's params. (cf's types
// leave a bindings.workflow() binding untyped, like USER_STATE.)
const workflow = () => env.SALES_REPORT as Workflow<ReportParams>;

let owner: TestUser; // admin of a company with the seed's orders: the approver
let starter: TestUser; // a member of the same company, who starts reports
let empty: TestUser; // admin of a company with no orders

function paramsFor(user: TestUser): ReportParams {
  return {
    tenant: { orgId: user.orgId, userId: user.userId, requestId: `test-${crypto.randomUUID()}` },
    reportId: crypto.randomUUID(),
    ...PERIOD,
  };
}

const approvalBy = (user: TestUser) => ({
  type: REPORT_APPROVAL.eventType,
  payload: { approverUserId: user.userId, requestId: `test-${crypto.randomUUID()}` } satisfies ApprovalPayload,
});

// Waits until save-report has run, so the run has reached the wait. The
// local test runtime still says "running" while a run waits for an event
// (Cloudflare itself says "waiting"), so the saved row is the signal here.
async function untilAwaitingApproval(orgId: string, reportId: string): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if ((await reportRows(orgId, reportId))[0]?.status === "awaiting_approval") return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Report ${reportId} never became awaiting_approval.`);
}

type RunStatus = Awaited<ReturnType<WorkflowInstance["status"]>>;

// Polls the run's own status, through the same Workflow API the tools use,
// and stops at once with the run's error if it fails.
async function untilStatus(run: WorkflowInstance, want: RunStatus["status"]): Promise<RunStatus> {
  for (let i = 0; i < 80; i++) {
    const status = await run.status();
    if (status.status === want) return status;
    if (status.status === "errored" || status.status === "terminated") {
      throw new Error(`The run ${status.status}: ${JSON.stringify(status.error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The run did not reach ${want}; it is ${(await run.status()).status}.`);
}


type Modify = Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0];

// Starts a run and waits for it to finish. `prepare` changes how the
// instance behaves before it starts: the approval it gets (mockEvent), a
// timeout, a failing step.
async function runReport(params: ReportParams, prepare: Modify): Promise<ReportOutcome> {
  const id = workflowInstanceId(params.tenant.orgId, params.reportId);
  await using instance = await introspectWorkflowInstance(workflow(), id);
  await instance.modify(prepare);
  await workflow().create({ id, params });
  await instance.waitForStatus("complete");
  return (await instance.getOutput()) as ReportOutcome;
}

type ReportRow = {
  user_id: string;
  status: string;
  current_step: string | null;
  reason: string | null;
  totals: ReportTotals | null;
  summary: string | null;
  approved_by: string | null;
  published: boolean;
};
const reportRows = (orgId: string, reportId: string) =>
  withOwnerDb(
    async (db) =>
      (
        await db.query<ReportRow>(
          `select user_id, status, current_step, reason, totals, summary, approved_by, published_at is not null as published
           from sales_reports where org_id = $1 and report_id = $2`,
          [orgId, reportId],
        )
      ).rows,
  );

// The same totals, worked out straight from the tables by the owner.
const expectedTotals = (orgId: string) =>
  withOwnerDb(async (db) => {
    const { rows } = await db.query<{ orders: number; units: number; cents: number }>(
      `select count(distinct o.order_id)::int as orders, sum(oi.quantity)::int as units,
              sum(round(oi.quantity * oi.unit_price * 100))::int as cents
       from orders o join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
       where o.org_id = $1 and o.order_date >= $2 and o.order_date < $3`,
      [orgId, PERIOD.periodStart, PERIOD.periodEnd],
    );
    return rows[0]!;
  });

beforeAll(async () => {
  owner = await signUpAndGetToken("Rania Reports");
  empty = await signUpAndGetToken("Emre Empty");
  await withOwnerDb((db) => seedCompany(db, owner.orgId));
  starter = await addMember("Sami Starter", owner);
});

describe("computeTotals (the compute-totals step)", () => {
  const line = (o: Partial<OrderLine>): OrderLine => ({
    orderId: 1, productId: 1, customerId: 1, month: "2026-01",
    productName: "Gloves", customerName: "Acme", units: 1, cents: 100, ...o,
  });

  it("lists every month of the period, oldest first, including empty ones", () => {
    expect(monthsBetween("2025-11-01", "2026-02-01")).toEqual(["2025-11", "2025-12", "2026-01"]);
    const t = computeTotals([line({ month: "2025-12" })], "2025-11-01", "2026-02-01");
    expect(t.byMonth.map((m) => [m.month, m.orders])).toEqual([["2025-11", 0], ["2025-12", 1], ["2026-01", 0]]);
  });

  it("counts an order once however many lines it has, and ranks by revenue", () => {
    const t = computeTotals(
      [
        line({ orderId: 1, productId: 1, units: 2, cents: 200 }),
        line({ orderId: 1, productId: 2, productName: "Tape", units: 1, cents: 900 }),
        line({ orderId: 2, productId: 1, customerId: 2, customerName: "Bolt", units: 1, cents: 100 }),
      ],
      "2026-01-01",
      "2026-02-01",
    );
    expect(t).toMatchObject({ orders: 2, units: 4, revenueCents: 1200 });
    expect(t.byProduct.map((p) => p.name)).toEqual(["Tape", "Gloves"]);
    expect(t.byCustomer).toEqual([
      { customerId: 1, name: "Acme", orders: 1, revenueCents: 1100 },
      { customerId: 2, name: "Bolt", orders: 1, revenueCents: 100 },
    ]);
  });

  it("gives the same answer for the same lines, whatever their order", () => {
    const lines = [line({ orderId: 1 }), line({ orderId: 2, productId: 2, productName: "Tape", cents: 100 })];
    const a = computeTotals(lines, "2026-01-01", "2026-02-01");
    expect(computeTotals([...lines].reverse(), "2026-01-01", "2026-02-01")).toEqual(a);
  });
});

describe("the generate_sales_report Workflow", () => {
  it("reads the year's orders, saves the totals, and publishes once another admin approves", async () => {
    const params = paramsFor(starter);
    const outcome = await runReport(params, (m) => m.mockEvent(approvalBy(owner)));
    expect(outcome).toEqual({ status: "published", reportId: params.reportId, approvedBy: owner.userId });

    const [row] = await reportRows(owner.orgId, params.reportId);
    expect(row).toMatchObject({ user_id: starter.userId, status: "published", approved_by: owner.userId, published: true, current_step: null, reason: null });
    const expected = await expectedTotals(owner.orgId);
    expect(expected.orders).toBeGreaterThan(0);
    expect(row!.totals).toMatchObject({ orders: expected.orders, units: expected.units, revenueCents: expected.cents });
    expect(row!.totals!.byMonth).toHaveLength(12);
    expect(row!.totals!.byMonth.reduce((sum, m) => sum + m.revenueCents, 0)).toBe(expected.cents);
    expect(row!.summary).toContain(`${expected.orders} orders`);
  });

  it("waits for the approval with the report saved, then goes on when the event arrives", async () => {
    const params = paramsFor(starter);
    const id = workflowInstanceId(owner.orgId, params.reportId);
    const run = await workflow().create({ id, params });

    // Saved and waiting: the instance runs nothing until the event comes.
    await untilAwaitingApproval(owner.orgId, params.reportId);
    expect((await reportRows(owner.orgId, params.reportId))[0]).toMatchObject({ status: "awaiting_approval", current_step: "wait-for-approval" });
    expect((await run.status()).status).not.toBe("complete");

    // What approve_report does.
    await (await workflow().get(id)).sendEvent(approvalBy(owner));
    await untilStatus(run, "complete");
    expect((await reportRows(owner.orgId, params.reportId))[0]!.status).toBe("published");
  });

  it("retries a failed page and a failed save, and still saves one report with the same totals", async () => {
    const params = paramsFor(starter);
    const outcome = await runReport(params, async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-orders-page-1" }, new Error("Connection terminated"), 2);
      await m.mockStepError({ name: "save-report" }, new Error("Connection terminated"), 1);
      await m.mockEvent(approvalBy(owner));
    });
    expect(outcome.status).toBe("published");

    const rows = await reportRows(owner.orgId, params.reportId);
    expect(rows).toHaveLength(1);
    const expected = await expectedTotals(owner.orgId);
    expect(rows[0]!.totals).toMatchObject({ orders: expected.orders, revenueCents: expected.cents });
  });

  it("only ever reads its own company's orders, and expires when nobody approves in time", async () => {
    const params = paramsFor(empty);
    const outcome = await runReport(params, (m) => m.forceEventTimeout({ name: "wait-for-approval" }));
    expect(outcome).toMatchObject({ status: "expired", reportId: params.reportId });

    const [row] = await reportRows(empty.orgId, params.reportId);
    expect(row).toMatchObject({ status: "expired", published: false });
    expect(row!.reason).toMatch(/no company admin approved this report within 7 days/);
    expect(row!.totals).toMatchObject({ orders: 0, units: 0, revenueCents: 0, byProduct: [], byCustomer: [] });
    expect(row!.summary).toContain("no orders");
  });

  it("refuses, writing nothing but the reason, when the starter has left before the run starts", async () => {
    const leaver = await signUpAndGetToken("Lena Leaver");
    await withOwnerDb((db) => seedCompany(db, leaver.orgId));
    await removeFromCompany(leaver);

    const params = paramsFor(leaver);
    const outcome = await runReport(params, async () => {});
    expect(outcome).toMatchObject({ status: "refused", reportId: params.reportId });

    const [row] = await reportRows(leaver.orgId, params.reportId);
    expect(row).toMatchObject({ status: "refused", totals: null, summary: null });
    expect(row!.reason).toContain("no longer a member");
  });

  it("refuses an approval from the person who started the report", async () => {
    const self = await signUpAndGetToken("Selma Self"); // an admin of her own company
    await withOwnerDb((db) => seedCompany(db, self.orgId));
    const params = paramsFor(self);
    const outcome = await runReport(params, (m) => m.mockEvent(approvalBy(self)));
    expect(outcome).toMatchObject({ status: "refused" });
    const [row] = await reportRows(self.orgId, params.reportId);
    expect(row).toMatchObject({ status: "refused", published: false, approved_by: null });
    expect(row!.reason).toMatch(/approved by a different admin/);
  });
});

// Authority at run time: the approval arrives while the approver is an
// admin, then they are demoted (or the starter removed) before the publish
// step runs. To hold that moment open, check-approval's first try fails, as
// a D1 blip would, and its retry waits the usual 10 seconds: the change is
// made in that gap, and the retry reads D1 again.
describe("re-checking right before publishing", () => {
  async function approveThenChange(params: ReportParams, approver: TestUser, change: () => Promise<void>) {
    const id = workflowInstanceId(params.tenant.orgId, params.reportId);
    await using instance = await introspectWorkflowInstance(workflow(), id);
    await instance.modify((m) => m.mockStepError({ name: "check-approval" }, new Error("D1 unavailable"), 1));
    const run = await workflow().create({ id, params });
    await untilAwaitingApproval(params.tenant.orgId, params.reportId);

    await (await workflow().get(id)).sendEvent(approvalBy(approver)); // an admin at this moment
    await change();
    return (await untilStatus(run, "complete")).output as ReportOutcome;
  }

  it("does not publish when the approver is demoted between approval and publish", async () => {
    const approver = await addMember("Dina Demoted", owner);
    await setRole(approver, "admin");
    const params = paramsFor(starter);

    const outcome = await approveThenChange(params, approver, () => setRole(approver, "member"));
    expect(outcome).toMatchObject({ status: "refused" });
    const [row] = await reportRows(owner.orgId, params.reportId);
    expect(row).toMatchObject({ status: "refused", published: false, approved_by: null });
    expect(row!.reason).toBe("Refused: the person who approved this report is no longer a company admin.");
  });

  it("does not publish when the starter is removed between approval and publish", async () => {
    const leaving = await addMember("Rafi Removed", owner);
    const params = paramsFor(leaving);

    const outcome = await approveThenChange(params, owner, () => removeFromCompany(leaving));
    expect(outcome).toMatchObject({ status: "refused" });
    const [row] = await reportRows(owner.orgId, params.reportId);
    expect(row).toMatchObject({ status: "refused", published: false });
    expect(row!.reason).toBe("Refused: the person who started this report is no longer a member of the company.");
  });
});

// Step 16: the starter is removed while the run reads the orders. The first
// page fails once (as a dropped connection would), and its retry waits 10
// seconds: the removal happens in that gap. save-report reads D1 again right
// before writing, so the report is refused and its totals are never saved.
describe("re-checking right before saving", () => {
  it("does not save the report when the starter is removed while the orders are read", async () => {
    const leaving = await addMember("Rania Removed-Mid-Run", owner);
    const params = paramsFor(leaving);
    const id = workflowInstanceId(params.tenant.orgId, params.reportId);
    await using instance = await introspectWorkflowInstance(workflow(), id);
    await instance.modify((m) => m.mockStepError({ name: "read-orders-page-1" }, new Error("Connection terminated"), 1));
    const run = await workflow().create({ id, params });

    // open-report has run (the row exists, still running): the starter was a member then.
    for (let i = 0; i < 40 && (await reportRows(owner.orgId, params.reportId)).length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect((await reportRows(owner.orgId, params.reportId))[0]?.status).toBe("running");
    await removeFromCompany(leaving);

    const outcome = (await untilStatus(run, "complete")).output as ReportOutcome;
    expect(outcome).toMatchObject({ status: "refused" });
    const [row] = await reportRows(owner.orgId, params.reportId);
    expect(row).toMatchObject({ status: "refused", totals: null, summary: null, published: false });
    expect(row!.reason).toMatch(/no longer a member of the company\. Nothing was saved/);
  });
});

describe("each database step run twice changes nothing more", () => {
  it("open-report, a page, save-report and publish-report", async () => {
    const params = paramsFor(starter);
    await startReport("HYPERDRIVE", params);
    await startReport("HYPERDRIVE", params); // a second run: no second row, no error

    const start = { orderId: 0, productId: 0 };
    const first = await readOrdersPage("HYPERDRIVE", params, start, "read-orders-page-1");
    const again = await readOrdersPage("HYPERDRIVE", params, start, "read-orders-page-1");
    expect(again).toEqual(first); // keyset paging: the same rows for the same start

    const totals = computeTotals(first.lines, params.periodStart, params.periodEnd);
    expect(await saveReport("HYPERDRIVE", params, totals, "first")).toBe("awaiting_approval");
    expect(await saveReport("HYPERDRIVE", params, totals, "second")).toBe("awaiting_approval");

    expect(await finishReport("HYPERDRIVE", params, { status: "published", approvedBy: owner.userId })).toBe("published");
    // A second publish, or a late refusal, finds it published and leaves it.
    expect(await finishReport("HYPERDRIVE", params, { status: "published", approvedBy: "someone-else" })).toBe("published");
    expect(await finishReport("HYPERDRIVE", params, { status: "refused", reason: "Too late." })).toBe("published");

    const rows = await reportRows(owner.orgId, params.reportId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ summary: "first", approved_by: owner.userId, reason: null });
  });
});
