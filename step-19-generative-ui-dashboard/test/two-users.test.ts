import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { expectNoTraceOf, type Pair, tool, twoCompanies } from "./tenancy/fixtures";

// Step 17: integration tests over MCP, as test users signed in through the
// real OAuth flow. Every call goes through /mcp: token check, scopes, Zod
// validation, the tenant module and row-level security, as a client's would.
//
// Three people, so both kinds of "my data" are covered:
//   Ana  (A's admin)   does the work
//   Amir (A's member)  same company, other user: sees company data (orders),
//                      never Ana's own things (her draft, her reports, her cursors)
//   Bilal (B's admin)  other company, on the enterprise tier: sees nothing of A
//
// test/tenancy/ proves the same per tool, for every tool; this file tells it
// as one story, so a reader sees what "one user can't see the other's data"
// means for this server.

let p: Pair;
let order: { order_id: number; order_no: string };
let runId: string;

beforeAll(async () => {
  p = await twoCompanies();
  const ana = p.a.admin;

  // Ana places an order (company data).
  const placed = await tool(ana, "create_order", {
    customer_id: p.a.only.customer_id,
    items: [{ product_id: p.a.only.product_id, quantity: 2 }],
  });
  expect(placed.isError, JSON.stringify(placed)).not.toBe(true);
  order = placed.structuredContent;

  // Ana builds a draft (her own).
  await tool(ana, "clear_draft", {});
  const added = await tool(ana, "add_to_draft", { product_id: p.a.only.product_id, quantity: 4, customer_id: p.a.only.customer_id });
  expect(added.isError, JSON.stringify(added)).not.toBe(true);

  // Ana starts a sales report (her own run). The Workflow is captured, not
  // run: this file is about who can see the run, not how it is built.
  const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as WorkflowInstance);
  try {
    const started = await tool(ana, "generate_sales_report", {});
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    runId = started.structuredContent.run_id;
  } finally {
    create.mockRestore();
  }
}, 300_000);

const orderNos = (result: { structuredContent: { orders: { order_no: string }[] } }) =>
  result.structuredContent.orders.map((o) => o.order_no);

describe("Ana sees her own work", () => {
  it("her order, her draft and her report run", async () => {
    const ana = p.a.admin;
    expect(orderNos(await tool(ana, "list_orders", { customer_id: p.a.only.customer_id, limit: 10 }))).toContain(order.order_no);
    expect((await tool(ana, "view_draft", {})).structuredContent.draft).toMatchObject({
      customer_id: p.a.only.customer_id,
      items: [expect.objectContaining({ product_id: p.a.only.product_id, quantity: 4 })],
    });
    const report = await tool(ana, "get_report_status", { run_id: runId });
    expect(report.isError, JSON.stringify(report)).not.toBe(true);
    expect(report.structuredContent.report.run_id).toBe(runId);
  });
});

describe("Amir, same company, other user", () => {
  it("sees the company's order", async () => {
    const result = await tool(p.a.member, "list_orders", { customer_id: p.a.only.customer_id, limit: 10 });
    expect(orderNos(result)).toContain(order.order_no);
  });

  it("does not see Ana's draft: his own is empty", async () => {
    // Not an error: an error would also show "no items", and would hide a
    // draft object shared by the whole company (refused by its owner check).
    const result = await tool(p.a.member, "view_draft", {});
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toEqual({ draft: null });
  });

  it("does not see Ana's report run, by its real id or in his list", async () => {
    const byId = await tool(p.a.member, "get_report_status", { run_id: runId });
    expect(byId.isError).toBe(true);
    expect(byId.content[0].text).toMatch(/No sales report .* was found among your reports/);
    expect(JSON.stringify(await tool(p.a.member, "get_report_status", {}))).not.toContain(runId);
  });

  it("sees his own draft and reports on his dashboard, never Ana's", async () => {
    const args = { title: "My work", period: "this_month", panels: [{ type: "draft" }, { type: "reports" }] };
    const hers = await tool(p.a.admin, "show_dashboard", args);
    expect(hers.structuredContent.panels[0].draft.items).toHaveLength(1);
    expect(hers.structuredContent.panels[1].reports.map((r: { run_id: string }) => r.run_id)).toContain(runId);
    const his = await tool(p.a.member, "show_dashboard", args);
    expect(his.isError, JSON.stringify(his)).not.toBe(true);
    expect(his.structuredContent.panels).toEqual([{ type: "draft", draft: null }, { type: "reports", reports: [] }]);
  });

  it("cannot use Ana's list_orders cursor", async () => {
    const ana = await tool(p.a.admin, "list_orders", { limit: 5 });
    expect(ana.structuredContent.next_cursor).toEqual(expect.any(String));
    const stolen = await tool(p.a.member, "list_orders", { limit: 5, cursor: ana.structuredContent.next_cursor });
    expect(stolen.isError).toBe(true);
    expect(stolen.content[0].text).toMatch(/not one this tool made for you/);
  });

  it("clearing his own draft leaves Ana's alone", async () => {
    await tool(p.a.member, "clear_draft", {});
    const anas = await tool(p.a.admin, "view_draft", {});
    expect(anas.structuredContent.draft.items).toHaveLength(1);
  });
});

describe("Bilal, other company", () => {
  it("does not see Ana's order, even asking for her customer", async () => {
    const all = await tool(p.b.admin, "list_orders", { limit: 50 });
    expect(orderNos(all)).not.toContain(order.order_no);
    expectNoTraceOf(p.a, all, "Bilal's list_orders");

    // A's customer id is real, just not B's: no rows, the same as an unknown id.
    const asked = await tool(p.b.admin, "list_orders", { customer_id: p.a.only.customer_id, limit: 10 });
    expectNoTraceOf(p.a, asked, "list_orders for A's customer");
    if (!asked.isError) expect(asked.structuredContent.orders).toEqual([]);
  });

  it("does not see Ana's draft or report run", async () => {
    expectNoTraceOf(p.a, await tool(p.b.admin, "view_draft", {}), "Bilal's view_draft");
    const byId = await tool(p.b.admin, "get_report_status", { run_id: runId });
    expect(byId.isError).toBe(true);
    expect(byId.content[0].text).toMatch(/No sales report .* was found among your reports/);
    expectNoTraceOf(p.a, byId, "get_report_status with A's run id");
  });

  it("cannot use Ana's cursor or order on her customer", async () => {
    const ana = await tool(p.a.admin, "list_orders", { limit: 5 });
    const stolen = await tool(p.b.admin, "list_orders", { limit: 5, cursor: ana.structuredContent.next_cursor });
    expect(stolen.isError).toBe(true);
    expectNoTraceOf(p.a, stolen, "list_orders with A's cursor");

    const refused = await tool(p.b.admin, "create_order", {
      customer_id: p.a.only.customer_id,
      items: [{ product_id: 1, quantity: 1 }],
    });
    expect(refused.isError).toBe(true);
    expectNoTraceOf(p.a, refused, "create_order for A's customer");
  });

  it("and A sees nothing of B either", async () => {
    expectNoTraceOf(p.b, await tool(p.a.admin, "list_orders", { limit: 50 }), "Ana's list_orders");
    expectNoTraceOf(p.b, await tool(p.a.member, "list_company_members", {}), "Amir's list_company_members");
  });
});
