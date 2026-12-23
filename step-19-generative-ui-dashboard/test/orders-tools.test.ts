import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// list_orders and get_sales_summary through the real /mcp endpoint, against
// the run's Neon branch, as the connector role. Seeded has the 130 sample
// orders; other is a second company with the same data; empty has none.

const call = callTool;
const listOrders = (user: TestUser, args: Record<string, unknown> = {}) => call(user, "list_orders", args);
const summary = (user: TestUser, args: Record<string, unknown>) => call(user, "get_sales_summary", args);

const TOTAL_REVENUE = 98584.65;
const TOTAL_ORDERS = 130;
const cents = (value: number) => Math.round(value * 100);
const sumCents = (rows: { [key: string]: any }[], column: string) => rows.reduce((total, row) => total + cents(row[column]), 0);

let seeded: TestUser;
let other: TestUser;
let empty: TestUser;
beforeAll(async () => {
  seeded = await signUpAndGetToken("Olive Orders");
  other = await signUpAndGetToken("Oscar Other");
  empty = await signUpAndGetToken("Ellie Empty");
  await withOwnerDb(async (db) => {
    await seedCompany(db, seeded.orgId);
    await seedCompany(db, other.orgId);
  });
});

// Follows next_cursor to the end and returns every order seen.
async function everyOrder(user: TestUser, args: Record<string, unknown>): Promise<any[]> {
  const seen: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const result = await listOrders(user, { ...args, ...(cursor && { cursor }) });
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    seen.push(...result.structuredContent.orders);
    cursor = result.structuredContent.next_cursor;
    if (!cursor) return seen;
  }
  throw new Error("more than 20 pages: the cursor is not moving forward");
}

describe("list_orders", () => {
  it("returns a first page of 20, newest first, with a cursor for more", async () => {
    const result = await listOrders(seeded);
    const orders = result.structuredContent.orders;
    expect(orders).toHaveLength(20);
    expect(result.structuredContent.next_cursor).toEqual(expect.any(String));
    const keys = orders.map((o: any) => `${o.order_date}#${String(o.order_id).padStart(10, "0")}`);
    expect([...keys].sort().reverse()).toEqual(keys);
    expect(orders[0]).toMatchObject({ order_no: expect.stringMatching(/^SO-\d+$/), customer: expect.any(String) });
    expect(result.content[0].text).toContain("more after these");
  });

  it("pages through every order exactly once, and the totals add up", async () => {
    const orders = await everyOrder(seeded, { limit: 50 });
    expect(orders).toHaveLength(TOTAL_ORDERS);
    expect(new Set(orders.map((o) => o.order_id)).size).toBe(TOTAL_ORDERS);
    expect(sumCents(orders, "total")).toBe(cents(TOTAL_REVENUE));
  });

  it("keeps pages stable when a new order arrives between two calls", async () => {
    const first = await listOrders(seeded, { limit: 10 });
    // A new order dated the same day as the newest one, so it sorts into page
    // one. With OFFSET, page two would start one row early and repeat the last
    // order of page one; the keyset starts after it whatever arrives.
    const newest = first.structuredContent.orders[0].order_date;
    await withOwnerDb((db) =>
      db.query(
        `insert into orders (org_id, order_no, customer_id, order_date)
         select org_id, 'SO-99999', customer_id, $2::date from customers where org_id = $1 limit 1`,
        [seeded.orgId, newest],
      ),
    );
    try {
      const second = await listOrders(seeded, { limit: 10, cursor: first.structuredContent.next_cursor });
      const firstIds = first.structuredContent.orders.map((o: any) => o.order_id);
      const secondIds = second.structuredContent.orders.map((o: any) => o.order_id);
      expect(secondIds).toHaveLength(10);
      expect(secondIds.filter((id: number) => firstIds.includes(id))).toEqual([]);
    } finally {
      await withOwnerDb((db) => db.query("delete from orders where org_id = $1 and order_no = 'SO-99999'", [seeded.orgId]));
    }
  });

  it("filters by date range", async () => {
    const orders = await everyOrder(seeded, { from: "2026-05-01", to: "2026-05-31", limit: 50 });
    expect(orders.length).toBeGreaterThan(0);
    for (const order of orders) expect(order.order_date >= "2026-05-01" && order.order_date <= "2026-05-31").toBe(true);
  });

  it("filters by customer and by product, matching get_sales_summary's counts", async () => {
    const customers = (await summary(seeded, { group_by: "customer", limit: 1 })).structuredContent.rows;
    const byCustomer = await everyOrder(seeded, { customer_id: customers[0].id, limit: 50 });
    expect(byCustomer).toHaveLength(customers[0].orders);
    for (const order of byCustomer) expect(order.customer_id).toBe(customers[0].id);

    const products = (await summary(seeded, { group_by: "product", limit: 1 })).structuredContent.rows;
    const byProduct = await everyOrder(seeded, { product_id: products[0].id, limit: 50 });
    expect(byProduct).toHaveLength(products[0].orders);
  });

  it("refuses a cursor used with different filters, or one it didn't make", async () => {
    const first = await listOrders(seeded, { limit: 5 });
    const moved = await listOrders(seeded, { limit: 5, from: "2026-01-01", cursor: first.structuredContent.next_cursor });
    expect(moved.isError).toBe(true);
    expect(moved.content[0].text).toContain("different filters");

    // Step 16: not even the shape of a cursor: refused by the input schema.
    const malformed = await listOrders(seeded, { cursor: "not-a-real-cursor" });
    expect(malformed.isError).toBe(true);
    expect(malformed.content[0].text).toContain("cursor must be the next_cursor text");

    // The right shape, but not signed by this tool: refused by the signature.
    const forged = await listOrders(seeded, { cursor: "bm90LWEtY3Vyc29y.c2lnbmF0dXJl" });
    expect(forged.isError).toBe(true);
    expect(forged.content[0].text).toContain("not one this tool made");
  });

  it.each([
    [{ limit: 51 }, "at most 50"],
    [{ limit: 0 }, "at least 1"],
    [{ customer_id: "Blue Door" }, "whole number taken from another tool"],
    [{ from: "2026-06-01", to: "2026-05-01" }, "is after"],
    [{ to: "2026-13-01" }, "not a real calendar date"],
  ])("explains bad input %j", async (args, hint) => {
    const result = await listOrders(seeded, args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(hint);
  });
});

describe("get_sales_summary", () => {
  it("by month: the latest 12 months, oldest first, adding up to the total", async () => {
    const result = await summary(seeded, { group_by: "month" });
    const { rows, totals, others } = result.structuredContent;
    expect(rows).toHaveLength(12);
    const months = rows.map((r: any) => r.group);
    expect(months).toEqual([...months].sort());
    expect(months.at(-1)).toBe("2026-11");
    for (const row of rows) expect(row.id).toBeNull();
    expect(others).toBeNull();
    expect(totals).toEqual({ orders: TOTAL_ORDERS, units: expect.any(Number), revenue: TOTAL_REVENUE });
    expect(sumCents(rows, "revenue")).toBe(cents(TOTAL_REVENUE));
  });

  it("by product: the top N with ids, and others makes up the rest exactly", async () => {
    const result = await summary(seeded, { group_by: "product", limit: 3 });
    const { rows, others, totals } = result.structuredContent;
    expect(rows).toHaveLength(3);
    expect(rows.map((r: any) => r.revenue)).toEqual([...rows.map((r: any) => r.revenue)].sort((a, b) => b - a));
    for (const row of rows) expect(row.id).toEqual(expect.any(Number));
    expect(others.groups).toBeGreaterThan(0);
    expect(sumCents(rows, "revenue") + cents(others.revenue)).toBe(cents(totals.revenue));
    expect(rows.reduce((n: number, r: any) => n + r.units, 0) + others.units).toBe(totals.units);
    expect(result.content[0].text).toContain("more product(s) together");
  });

  it("agrees with answer_business_question over the same dates", async () => {
    const range = { from: "2026-03-01", to: "2026-05-31" };
    const months = await summary(seeded, { group_by: "month", ...range });
    // Step 17: answer_business_question no longer has monthly_revenue, so
    // the two tools are compared on the period's total revenue instead.
    const answer = await call(seeded, "answer_business_question", { question: "average_order_value", ...range });
    const total = months.structuredContent.rows.reduce((n: number, r: any) => n + r.revenue, 0);
    expect(Math.round(total * 100) / 100).toBe(answer.structuredContent.rows[0].revenue);
    expect(months.structuredContent.rows.reduce((n: number, r: any) => n + r.orders, 0)).toBe(answer.structuredContent.rows[0].orders);
  });

  it("explains bad input", async () => {
    const result = await summary(seeded, { group_by: "region" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("month, product or customer");
  });
});

describe("each company sees only its own orders", () => {
  it("gives a company without data no orders and zero totals", async () => {
    const orders = await listOrders(empty);
    expect(orders.structuredContent).toEqual({ orders: [], next_cursor: null });
    const totals = await summary(empty, { group_by: "customer" });
    expect(totals.structuredContent.rows).toEqual([]);
    expect(totals.structuredContent.totals).toEqual({ orders: 0, units: 0, revenue: 0 });
  });

  it("answers another company's customer id exactly like an id that doesn't exist", async () => {
    // Both companies hold the same ids, so use an id only the other company
    // has: a customer added to it alone.
    const { rows } = await withOwnerDb((db) =>
      db.query<{ customer_id: number }>(
        "insert into customers (org_id, name, email, city) values ($1, 'Only Other Co', 'only@other.example', 'Oslo') returning customer_id",
        [other.orgId],
      ),
    );
    const theirs = await listOrders(seeded, { customer_id: rows[0]!.customer_id });
    const missing = await listOrders(seeded, { customer_id: 2_000_000_000 });
    expect(theirs).toEqual(missing);
    expect(theirs.structuredContent.orders).toEqual([]);
  });
});

describe("a database outage", () => {
  afterEach(() => vi.restoreAllMocks());

  // The request's first connection (the tenant router reading where the
  // company lives) goes through; the tool's own connection then fails, as if
  // the database dropped mid-request. (When the database is down from the
  // start, the request is refused with 503 instead: test/tenant-router.test.ts.)
  function failAfterTenantLookup(): void {
    const realConnect = Client.prototype.connect;
    let calls = 0;
    vi.spyOn(Client.prototype, "connect").mockImplementation(function (this: Client) {
      calls += 1;
      return calls === 1 ? (realConnect as () => Promise<Client>).call(this) : Promise.reject(new Error("connect ETIMEDOUT secret-host.neon.tech"));
    } as typeof realConnect);
  }

  it("becomes a recoverable error without internals", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [name, args] of [
      ["list_orders", {}],
      ["get_sales_summary", { group_by: "month" }],
    ] as const) {
      failAfterTenantLookup();
      const result = await call(seeded, name, args);
      vi.mocked(Client.prototype.connect).mockRestore();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("sales database could not be reached");
      expect(result.content[0].text).not.toContain("secret-host");
    }
  });
});
