import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { dashboardOutputSchema } from "../src/schemas/dashboard";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// Step 19: show_dashboard through /mcp, against real Postgres. Its figures
// must equal the tools that already answer the same questions. What it can't
// show of another company or user: test/tenancy/tools.test.ts and
// test/two-users.test.ts.

let seeded: TestUser;
let empty: TestUser;
beforeAll(async () => {
  seeded = await signUpAndGetToken("Dana Dashboard");
  empty = await signUpAndGetToken("Nina New");
  await withOwnerDb((db) => seedCompany(db, seeded.orgId));
});

const HALF = { from: "2026-01-01", to: "2026-06-30" };
const show = async (panels: Record<string, unknown>[], over: Record<string, unknown> = { period: "custom", ...HALF }, user = seeded) => {
  const result = await callTool(user, "show_dashboard", { title: "Test", panels, ...over });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  return { ...dashboardOutputSchema.parse(result.structuredContent), text: result.content[0].text as string } as any; // any: read by panel type
};

describe("show_dashboard's figures", () => {
  it("equal get_sales_summary's for the same dates", async () => {
    const { panels } = await show([{ type: "kpis" }, ...["month", "product", "customer"].map((group_by) => ({ type: "chart", group_by }))]);
    for (const [i, group_by] of ["month", "product", "customer"].entries()) {
      const summary = (await callTool(seeded, "get_sales_summary", { group_by, ...HALF, limit: group_by === "month" ? 36 : 10 })).structuredContent;
      expect(panels[0].current).toMatchObject(summary.totals);
      expect(panels[i + 1].rows).toEqual(summary.rows);
      expect(panels[i + 1].others?.revenue ?? null).toBe(summary.others?.revenue ?? null);
    }
    const { revenue, orders, average_order_value } = panels[0].current;
    expect(revenue).toBeGreaterThan(0);
    expect(average_order_value).toBeCloseTo(revenue / orders, 2);
  });

  it("every grouping adds up to the same revenue", async () => {
    const { panels } = await show([{ type: "kpis" }, ...["month", "product", "customer", "category", "city"].map((group_by) => ({ type: "chart", group_by }))]);
    for (const chart of panels.slice(1)) {
      const total = chart.rows.reduce((sum: number, row: { revenue: number }) => sum + row.revenue, chart.others?.revenue ?? 0);
      expect(total, chart.group_by).toBeCloseTo(panels[0].current.revenue, 2);
    }
  });

  it("compare with the six months before", async () => {
    const { panels } = await show([{ type: "kpis" }]);
    const before = (await callTool(seeded, "get_sales_summary", { group_by: "month", from: "2025-07-01", to: "2025-12-31" })).structuredContent;
    expect(panels[0].previous).toMatchObject({ from: "2025-07-01", to: "2025-12-31", ...before.totals });
  });
});

describe("show_dashboard's tables", () => {
  it("keep to the limit and say when there is more", async () => {
    const { panels } = await show([{ type: "table", view: "orders", limit: 3 }, { type: "table", view: "biggest_orders" }]);
    expect(panels[0]).toMatchObject({ more: true });
    expect(panels[0].rows).toHaveLength(3);
    const listed = (await callTool(seeded, "list_orders", { ...HALF, limit: 3 })).structuredContent.orders;
    expect(panels[0].rows.map((row: unknown[]) => row[0])).toEqual(listed.map((o: { order_no: string }) => o.order_no));
    const values = panels[1].rows.map((row: number[]) => row[3]);
    expect(values).toEqual([...values].sort((a, b) => b - a));
  });

  it.each(["lapsed_customers", "repeat_customers", "unsold_products"])("%s has the rows answer_business_question gives", async (question) => {
    const { panels } = await show([{ type: "table", view: question }]);
    const { rows } = (await callTool(seeded, "answer_business_question", { question, ...HALF, limit: 10 })).structuredContent;
    expect(panels[0].rows.map((row: string[]) => row[0])).toEqual(rows.map((row: Record<string, string>) => row.customer ?? row.product));
    for (const row of panels[0].rows) expect(row).toHaveLength(panels[0].columns.length);
  });
});

// "Who stopped ordering?" needs all_time: a 12-month period covers all the
// sample's orders, so it can show nobody who stopped.
describe("the screen for who stopped ordering", () => {
  it("lists the customers with no order in the 90 days up to the latest", async () => {
    const { panels, text } = await show([{ type: "table", view: "lapsed_customers" }], { period: "all_time" });
    expect(text).toContain("no order in the 90 days up to the latest one");
    // Over other dates the same table must not claim that they stopped.
    expect((await show([{ type: "table", view: "lapsed_customers" }])).text).toContain("they may not have stopped");
    const { rows } = (await callTool(seeded, "answer_business_question", { question: "lapsed_customers" })).structuredContent;
    expect(rows.length).toBeGreaterThan(0);
    expect(panels[0].rows.map((row: string[]) => row[0])).toEqual(rows.map((row: { customer: string }) => row.customer));
  });
});

describe("show_dashboard's period", () => {
  it("follows the company's fiscal year, and says so", async () => {
    await callTool(seeded, "update_company_settings", { currency: "USD", fiscal_year_start_month: 2, sales_threshold: 1000 });
    const { period, text } = await show([{ type: "kpis" }], { period: "last_quarter" });
    expect(["02", "05", "08", "11"]).toContain(period.from.slice(5, 7));
    expect(text).toContain("starts in month 2");
  });

  it("counts calendar quarters without settings, and says so", async () => {
    const { period, text } = await show([{ type: "kpis" }], { period: "last_quarter" }, empty);
    expect(["01", "04", "07", "10"]).toContain(period.from.slice(5, 7));
    expect(text).toContain("no settings");
  });

  it.each([
    [{ period: "custom", from: "2026-01-01" }, /needs both from and to/],
    [{ period: "custom", from: "2026-02-01", to: "2026-01-01" }, /is after to/],
    [{ period: "last_month", ...HALF }, /only go with period custom/],
  ])("refuses %j with a reason", async (over, why) => {
    const result = await callTool(seeded, "show_dashboard", { title: "Test", panels: [{ type: "kpis" }], ...over });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(why);
  });
});

describe("show_dashboard's other panels", () => {
  it("a new company gets an honest, empty screen", async () => {
    const { panels } = await show([{ type: "kpis" }, { type: "chart", group_by: "product" }, { type: "forecast" }, { type: "draft" }, { type: "imports" }, { type: "reports" }], { period: "last_12_months" }, empty);
    expect(panels[0].current).toEqual({ orders: 0, units: 0, revenue: 0, average_order_value: 0 });
    expect(panels[1]).toMatchObject({ rows: [], others: null });
    expect(panels[2]).toMatchObject({ actual: [], estimate: [] });
    expect(panels.slice(3)).toEqual([{ type: "draft", draft: null }, { type: "imports", imports: [] }, { type: "reports", reports: [] }]);
  });

  it("keeps the order asked for, and one failing panel doesn't take the others down", async () => {
    // The user's object answers the read limit, but not the draft.
    const broken = vi.spyOn(env.USER_STATE, "getByName").mockReturnValue({
      hitLimit: async () => ({ allowed: true, limit: 60, retry_after_seconds: 0 }),
      viewDraft: async () => {
        throw new Error("unreachable");
      },
    } as never);
    try {
      const { panels, text } = await show([{ type: "draft" }, { type: "kpis" }, { type: "imports" }]);
      expect(panels.map((panel: { type: string }) => panel.type)).toEqual(["error", "kpis", "imports"]);
      expect(panels[0]).toMatchObject({ panel: "draft" });
      expect(text).toContain("The draft panel could not be shown");
      expect(JSON.stringify(panels)).not.toContain("unreachable");
    } finally {
      broken.mockRestore();
    }
  });
});
