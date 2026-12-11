import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import { readOrdersPage, saveReport, startReport } from "../src/reports/store";
import { computeTotals, monthsBetween } from "../src/reports/totals";
import type { OrderLine, ReportOutcome, ReportParams, ReportTotals } from "../src/schemas/reports";
import { workflowInstanceId } from "../src/tenant/names";
import { removeFromCompany, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";

// The generate_sales_report Workflow (step 13, prompt 3), run for real in
// the Workers runtime against this run's Neon branch. The tools that start
// it come in prompt 4, so these tests start runs on the binding themselves,
// with params built the way start_sales_report will build them.

// The seed data runs from 2025-12 to 2026-11: twelve whole months.
const PERIOD = { periodStart: "2025-12-01", periodEnd: "2026-12-01" };

// The SALES_REPORT binding, typed with this Workflow's params. (cf's types
// leave a bindings.workflow() binding untyped, like USER_STATE.)
const workflow = () => env.SALES_REPORT as Workflow<ReportParams>;

let seeded: TestUser; // a company with the seed's orders
let empty: TestUser; // a company with none

function paramsFor(user: TestUser): ReportParams {
  return {
    tenant: { orgId: user.orgId, userId: user.userId, requestId: `test-${crypto.randomUUID()}` },
    reportId: crypto.randomUUID(),
    ...PERIOD,
  };
}

// Starts a run and waits for it to finish. `prepare` can change how the
// instance behaves (mock a failing step) before it starts.
async function runReport(
  params: ReportParams,
  prepare?: Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0],
): Promise<ReportOutcome> {
  const id = workflowInstanceId(params.tenant.orgId, params.reportId);
  await using instance = await introspectWorkflowInstance(workflow(), id);
  if (prepare) await instance.modify(prepare);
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
};
const reportRows = (orgId: string, reportId: string) =>
  withOwnerDb(
    async (db) =>
      (
        await db.query<ReportRow>(
          "select user_id, status, current_step, reason, totals, summary from sales_reports where org_id = $1 and report_id = $2",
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
  seeded = await signUpAndGetToken("Rania Reports");
  empty = await signUpAndGetToken("Emre Empty");
  await withOwnerDb((db) => seedCompany(db, seeded.orgId));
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
  it("reads the year's orders, saves the totals for the user, and waits for approval", async () => {
    const params = paramsFor(seeded);
    const outcome = await runReport(params);
    expect(outcome).toEqual({ status: "awaiting_approval", reportId: params.reportId });

    const [row] = await reportRows(seeded.orgId, params.reportId);
    expect(row).toMatchObject({ user_id: seeded.userId, status: "awaiting_approval", current_step: "wait-for-approval", reason: null });
    const expected = await expectedTotals(seeded.orgId);
    expect(expected.orders).toBeGreaterThan(0);
    expect(row!.totals).toMatchObject({ orders: expected.orders, units: expected.units, revenueCents: expected.cents });
    expect(row!.totals!.byMonth).toHaveLength(12);
    expect(row!.totals!.byMonth.reduce((sum, m) => sum + m.revenueCents, 0)).toBe(expected.cents);
    expect(row!.summary).toContain(`${expected.orders} orders`);
  });

  it("retries a failed page and a failed save, and still saves one report with the same totals", async () => {
    const params = paramsFor(seeded);
    const outcome = await runReport(params, async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-orders-page-1" }, new Error("Connection terminated"), 2);
      await m.mockStepError({ name: "save-report" }, new Error("Connection terminated"), 1);
    });
    expect(outcome.status).toBe("awaiting_approval");

    const rows = await reportRows(seeded.orgId, params.reportId);
    expect(rows).toHaveLength(1);
    const expected = await expectedTotals(seeded.orgId);
    expect(rows[0]!.totals).toMatchObject({ orders: expected.orders, revenueCents: expected.cents });
  });

  it("only ever reads its own company's orders", async () => {
    const params = paramsFor(empty);
    expect((await runReport(params)).status).toBe("awaiting_approval");
    const [row] = await reportRows(empty.orgId, params.reportId);
    expect(row!.totals).toMatchObject({ orders: 0, units: 0, revenueCents: 0, byProduct: [], byCustomer: [] });
    expect(row!.summary).toContain("no orders");
  });

  it("refuses, writing nothing but the reason, when the starter has left the company", async () => {
    const leaver = await signUpAndGetToken("Lena Leaver");
    await withOwnerDb((db) => seedCompany(db, leaver.orgId));
    await removeFromCompany(leaver);

    const params = paramsFor(leaver);
    const outcome = await runReport(params);
    expect(outcome).toMatchObject({ status: "refused", reportId: params.reportId });

    const [row] = await reportRows(leaver.orgId, params.reportId);
    expect(row).toMatchObject({ status: "refused", totals: null, summary: null });
    expect(row!.reason).toContain("no longer a member");
  });
});

describe("each database step run twice changes nothing more", () => {
  it("open-report, a page and save-report", async () => {
    const params = paramsFor(seeded);
    await startReport("HYPERDRIVE", params);
    await startReport("HYPERDRIVE", params); // a second run: no second row, no error

    const start = { orderId: 0, productId: 0 };
    const first = await readOrdersPage("HYPERDRIVE", params, start, "read-orders-page-1");
    const again = await readOrdersPage("HYPERDRIVE", params, start, "read-orders-page-1");
    expect(again).toEqual(first); // keyset paging: the same rows for the same start

    const totals = computeTotals(first.lines, params.periodStart, params.periodEnd);
    expect(await saveReport("HYPERDRIVE", params, totals, "first")).toBe("awaiting_approval");
    expect(await saveReport("HYPERDRIVE", params, totals, "second")).toBe("awaiting_approval");

    const rows = await reportRows(seeded.orgId, params.reportId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toBe("first"); // the second save found it saved and left it
  });
});
