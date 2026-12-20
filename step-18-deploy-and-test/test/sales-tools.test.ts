import { exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { withOwnerDb } from "./owner-db";
import { MCP_URL, signUpAndGetToken, type TestUser } from "./auth-helpers";

// The three sales tools, called through the real /mcp endpoint, against the
// real Neon branch made for this run. Seeded has the sample data copied into
// its company (as `npm run db:seed` does); empty has none.

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "sales-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function rpc(user: TestUser, method: string, params: Record<string, unknown>, name?: string): Promise<any> { // any: raw JSON-RPC from the wire
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name && { "mcp-name": name }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  const text = await response.text();
  const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(data);
}

async function call(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result
  return (await rpc(user, "tools/call", { name, arguments: args }, name)).result;
}

const ask = (user: TestUser, args: Record<string, unknown>) => call(user, "answer_business_question", args);

let seeded: TestUser;
let empty: TestUser;
beforeAll(async () => {
  seeded = await signUpAndGetToken("Sam Seeded");
  empty = await signUpAndGetToken("Eve Empty");
  // Seeding writes categories, customers and products, which only the owner
  // may do (the connector can only add orders).
  await withOwnerDb((db) => seedCompany(db, seeded.orgId));
});

// The sample data's total, the same in the 1NF and 3NF tables.
const TOTAL_REVENUE = 98584.65;
const sum = (rows: Record<string, number>[], column: string) =>
  Math.round(rows.reduce((total, row) => total + (row[column] ?? 0), 0) * 100) / 100;

describe("describe_schema", () => {
  it("describes the five tables, with the company in every key", async () => {
    const result = await call(seeded, "describe_schema", {});
    expect(result.isError).not.toBe(true);
    const tables = Object.fromEntries(result.structuredContent.tables.map((t: any) => [t.name, t]));
    expect(Object.keys(tables)).toEqual(["categories", "customers", "products", "orders", "order_items"]);

    expect(tables.orders.primaryKey).toEqual(["org_id", "order_id"]);
    expect(tables.order_items.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(tables.orders.foreignKeys).toContainEqual({
      columns: ["org_id", "customer_id"],
      referencesTable: "customers",
      referencesColumns: ["org_id", "customer_id"],
    });
    expect(tables.customers.uniqueKeys).toContainEqual(["org_id", "email"]);
    expect(tables.order_items.checks.join(" ")).toContain("quantity > 0");
    expect(tables.orders.rowsInYourCompany).toBe(130);
  });

  it("counts only the caller's company", async () => {
    const result = await call(empty, "describe_schema", { table: "orders" });
    expect(result.structuredContent.tables).toHaveLength(1);
    expect(result.structuredContent.tables[0].rowsInYourCompany).toBe(0);
  });
});

describe("answer_business_question", () => {
  // Step 17: removed after the tool-choice eval review, because
  // get_sales_summary answers each of them (with a chart).
  it.each(["monthly_revenue", "top_products", "best_customers"])("no longer answers %s, and says which questions it has", async (question) => {
    const result = await ask(seeded, { question });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("question must be one of: revenue_by_category,");
  });

  it("revenue_by_city adds up to the sample data's total", async () => {
    const result = await ask(seeded, { question: "revenue_by_city", limit: 25 });
    expect(sum(result.structuredContent.rows, "revenue")).toBe(TOTAL_REVENUE);
  });

  it("revenue_by_category and average_order_value agree with the total", async () => {
    const categories = await ask(seeded, { question: "revenue_by_category" });
    expect(sum(categories.structuredContent.rows, "revenue")).toBe(TOTAL_REVENUE);
    // Nitrile Gloves were filed under Safety for a month in the spreadsheet; not here.
    expect(categories.structuredContent.rows.map((r: any) => r.category)).not.toContain("Safety");

    const average = await ask(seeded, { question: "average_order_value" });
    expect(average.structuredContent.rows[0]).toEqual({
      orders: 130,
      revenue: TOTAL_REVENUE,
      average_order_value: Math.round((TOTAL_REVENUE / 130) * 100) / 100,
    });
  });

  it("ranks biggest_orders by value and honours the limit", async () => {
    const result = await ask(seeded, { question: "biggest_orders", limit: 3 });
    const values = result.structuredContent.rows.map((r: any) => r.value);
    expect(values).toHaveLength(3);
    expect([...values].sort((a, b) => b - a)).toEqual(values);
    expect(result.content[0].text).toContain("Biggest orders");
  });

  it("filters by date range", async () => {
    const may = await ask(seeded, { question: "biggest_orders", from: "2026-05-01", to: "2026-05-31", limit: 25 });
    const dates = may.structuredContent.rows.map((r: any) => r.order_date as string);
    expect(dates.length).toBeGreaterThan(0);
    expect(dates.every((d: string) => d.startsWith("2026-05"))).toBe(true);
    expect(may.structuredContent).toMatchObject({ from: "2026-05-01", to: "2026-05-31" });
  });

  it("answers every question without an error", async () => {
    const names = [
      "revenue_by_category", "average_order_value", "revenue_by_city", "repeat_customers", "biggest_orders",
      "unsold_products", "lapsed_customers",
    ];
    for (const question of names) {
      const result = await ask(seeded, { question });
      expect(result.isError, `${question}: ${result.content?.[0]?.text}`).not.toBe(true);
    }
    // The Floor Scrubber sold once, in August: unsold in the autumn.
    const unsold = await ask(seeded, { question: "unsold_products", from: "2026-09-01" });
    expect(unsold.structuredContent.rows).toContainEqual(expect.objectContaining({ product: "Industrial Floor Scrubber", last_sold: "2026-08-07" }));
    // Harbor View Hotel ordered once, in March.
    const lapsed = await ask(seeded, { question: "lapsed_customers" });
    expect(lapsed.structuredContent.rows).toContainEqual(expect.objectContaining({ customer: "Harbor View Hotel", last_order: "2026-03-18" }));
  });

  it.each([
    [{ question: "drop_tables" }, "question must be one of"],
    [{ question: "revenue_by_category", from: "May 2026" }, "like 2026-05-01"],
    [{ question: "revenue_by_category", from: "2026-02-30" }, "not a real calendar date"],
    [{ question: "biggest_orders", limit: 500 }, "at most 25"],
    [{ question: "revenue_by_category", from: "2026-06-01", to: "2026-05-01" }, "is after"],
  ])("explains bad input %j", async (args, hint) => {
    const result = await ask(seeded, args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(hint);
  });

  it("refuses SQL: there is no argument that takes it", async () => {
    const result = await ask(seeded, { question: "average_order_value", sql: "select * from customers" });
    // Unknown keys are dropped by the schema, so the fixed query runs as usual.
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.columns).toEqual(["orders", "revenue", "average_order_value"]);
  });
});

describe("compare_designs", () => {
  it("customer_cities finds Blue Door Bakery's two cities and the one it keeps", async () => {
    const result = await call(seeded, "compare_designs", { question: "customer_cities" });
    expect(result.structuredContent.differences).toEqual([
      { email: "orders@bluedoorbakery.com", flatCities: ["Portland", "Seattle"], normalizedCity: "Seattle" },
    ]);
    expect(result.structuredContent.anomalies[0]).toContain("update anomaly");
  });

  it("customer_count shows the double-counted spelling", async () => {
    const result = await call(seeded, "compare_designs", { question: "customer_count" });
    expect(result.structuredContent.flatSpreadsheet).toEqual([{ customer_names: 18, customer_emails: 17 }]);
    expect(result.structuredContent.normalized).toEqual([{ customers: 17 }]);
    expect(result.structuredContent.differences[0]).toMatchObject({ normalizedName: "Green Leaf Grocers" });
  });

  it("revenue_by_category flags the list cells and the stray category", async () => {
    const result = await call(seeded, "compare_designs", { question: "revenue_by_category" });
    const anomalies = result.structuredContent.anomalies.join(" ");
    expect(anomalies).toContain("4 spreadsheet rows list several products");
    expect(anomalies).toContain("Safety");
    expect(sum(result.structuredContent.normalized, "revenue")).toBe(TOTAL_REVENUE);
  });

  it("units_by_product finds products hidden in list cells", async () => {
    const result = await call(seeded, "compare_designs", { question: "units_by_product" });
    const lid = result.structuredContent.differences.find((d: any) => d.product === "Compostable Lid (50)");
    expect(lid.normalized - lid.flatSpreadsheet).toBe(10);
  });
});

describe("each company sees only its own sales", () => {
  it("gives a company without data empty answers, never another company's", async () => {
    for (const question of ["revenue_by_category", "revenue_by_city", "repeat_customers", "biggest_orders", "lapsed_customers"]) {
      const result = await ask(empty, { question });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent.rows, question).toEqual([]);
    }
    const average = await ask(empty, { question: "average_order_value" });
    expect(average.structuredContent.rows[0]).toEqual({ orders: 0, revenue: 0, average_order_value: 0 });
  });

  it("shows only the spreadsheet side of compare_designs to a company without data", async () => {
    const result = await call(empty, "compare_designs", { question: "customer_cities" });
    expect(result.structuredContent.normalized).toEqual([]);
    expect(result.structuredContent.anomalies.join(" ")).toContain("no rows in the normalized tables");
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
      ["describe_schema", {}],
      ["answer_business_question", { question: "revenue_by_category" }],
      ["compare_designs", { question: "customer_count" }],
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
