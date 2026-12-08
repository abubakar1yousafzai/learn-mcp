import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// create_order through the real /mcp endpoint, as the connector role, against
// the run's Neon branch. Shop has the sample data; other is a second company
// with the same data plus one product of its own.

let shop: TestUser;
let other: TestUser;
let customerId: number;
let products: { product_id: number; list_price: number }[];
let othersOwnProduct: number;

const create = (args: Record<string, unknown>) => callTool(shop, "create_order", args);

// Rows in the database, read as the owner (not through the tool under test).
const orderCount = (orgId: string) =>
  withOwnerDb(async (db) => (await db.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId])).rows[0]!.n);
const lineCount = (orgId: string) =>
  withOwnerDb(async (db) => (await db.query<{ n: number }>("select count(*)::int as n from order_items where org_id = $1", [orgId])).rows[0]!.n);

beforeAll(async () => {
  shop = await signUpAndGetToken("Cora Create");
  other = await signUpAndGetToken("Otto Other");
  await withOwnerDb(async (db) => {
    await seedCompany(db, shop.orgId);
    await seedCompany(db, other.orgId);
    customerId = (await db.query("select customer_id from customers where org_id = $1 order by customer_id limit 1", [shop.orgId])).rows[0].customer_id;
    products = (
      await db.query("select product_id, list_price::float8 as list_price from products where org_id = $1 order by product_id limit 3", [shop.orgId])
    ).rows;
    othersOwnProduct = (
      await db.query(
        `insert into products (org_id, category_id, name, list_price)
         select org_id, category_id, 'Other Co Exclusive', 9.99 from categories where org_id = $1 limit 1
         returning product_id`,
        [other.orgId],
      )
    ).rows[0].product_id;
  });
});

describe("create_order", () => {
  it("saves the order and its lines, charging each product's current list price", async () => {
    const [a, b] = products;
    const result = await create({ customer_id: customerId, order_date: "2026-11-30", items: [{ product_id: a!.product_id, quantity: 3 }, { product_id: b!.product_id, quantity: 1 }] });
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);

    const order = result.structuredContent;
    // The sample data ends at SO-10130, so this company's next is SO-10131.
    expect(order).toMatchObject({ order_no: "SO-10131", order_date: "2026-11-30", customer_id: customerId });
    expect(order.lines).toHaveLength(2);
    for (const line of order.lines) {
      const listPrice = products.find((p) => p.product_id === line.product_id)!.list_price;
      expect(line.unit_price).toBe(listPrice);
    }
    const expected = Math.round((3 * a!.list_price + b!.list_price) * 100) / 100;
    expect(order.total).toBe(expected);
    expect(result.content[0].text).toContain("Created SO-10131");

    // It is really there, and list_orders shows it first.
    const listed = await callTool(shop, "list_orders", { limit: 1 });
    expect(listed.structuredContent.orders[0]).toMatchObject({ order_no: "SO-10131", items: 2, units: 4, total: expected });
  });

  it("keeps the charged price when the list price changes later", async () => {
    const product = products[2]!;
    const created = (await create({ customer_id: customerId, items: [{ product_id: product.product_id, quantity: 2 }] })).structuredContent;
    await withOwnerDb((db) => db.query("update products set list_price = list_price + 5 where org_id = $1 and product_id = $2", [shop.orgId, product.product_id]));
    try {
      const saved = await withOwnerDb(async (db) =>
        (await db.query("select unit_price::float8 as unit_price from order_items where org_id = $1 and order_id = $2", [shop.orgId, created.order_id])).rows[0],
      );
      expect(saved.unit_price).toBe(product.list_price);
    } finally {
      await withOwnerDb((db) => db.query("update products set list_price = list_price - 5 where org_id = $1 and product_id = $2", [shop.orgId, product.product_id]));
    }
  });

  it("dates the order today (UTC) when no date is given", async () => {
    const result = await create({ customer_id: customerId, items: [{ product_id: products[0]!.product_id, quantity: 1 }] });
    expect(result.structuredContent.order_date).toBe(new Date().toISOString().slice(0, 10));
  });

  it("ignores a price the model tries to set", async () => {
    const product = products[0]!;
    const result = await create({ customer_id: customerId, items: [{ product_id: product.product_id, quantity: 1, unit_price: 0.01 }] });
    expect(result.structuredContent.lines[0].unit_price).toBe(product.list_price);
  });

  it("gives concurrent orders different, consecutive numbers", async () => {
    const before = await orderCount(shop.orgId);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => create({ customer_id: customerId, items: [{ product_id: products[1]!.product_id, quantity: 1 }] })),
    );
    for (const result of results) expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    const numbers = results.map((r) => Number(r.structuredContent.order_no.slice(3))).sort();
    expect(new Set(numbers).size).toBe(4);
    expect(numbers.at(-1)! - numbers[0]!).toBe(3);
    expect(await orderCount(shop.orgId)).toBe(before + 4);
  });
});

describe("create_order refuses what it can't save, and saves nothing", () => {
  const item = () => ({ product_id: products[0]!.product_id, quantity: 1 });

  it.each([
    [() => ({ customer_id: customerId, items: [] }), "at least one product"],
    [() => ({ customer_id: customerId, items: [item(), item()] }), "only once in items"],
    [() => ({ customer_id: customerId, items: [{ ...item(), quantity: 0 }] }), "at least 1"],
    [() => ({ customer_id: customerId, items: [{ ...item(), quantity: 1001 }] }), "at most 1000"],
    [() => ({ customer_id: customerId, items: [{ ...item(), quantity: 2.5 }] }), "whole number"],
    [() => ({ customer_id: customerId, order_date: "2999-01-01", items: [item()] }), "can't be in the future"],
    [() => ({ customer_id: customerId, order_date: "30/11/2026", items: [item()] }), "like 2026-05-01"],
    [() => ({ customer_id: "Blue Door Bakery", items: [item()] }), "whole number taken from another tool"],
    [() => ({ customer_id: customerId }), "items"],
    [
      () => ({ customer_id: customerId, items: Array.from({ length: 21 }, (_, i) => ({ product_id: i + 1, quantity: 1 })) }),
      "at most 20 products",
    ],
  ])("schema: %#", async (args, hint) => {
    const before = await orderCount(shop.orgId);
    const result = await create(args());
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(hint);
    expect(await orderCount(shop.orgId)).toBe(before);
  });

  it("an unknown customer", async () => {
    const before = await orderCount(shop.orgId);
    const result = await create({ customer_id: 2_000_000_000, items: [item()] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("customer_id 2000000000 was not found in your company");
    expect(await orderCount(shop.orgId)).toBe(before);
  });

  it("one unknown product among good ones: no order and no lines at all", async () => {
    const orders = await orderCount(shop.orgId);
    const lines = await lineCount(shop.orgId);
    const result = await create({ customer_id: customerId, items: [item(), { product_id: 2_000_000_000, quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("product_id 2000000000 was not found in your company");
    expect(await orderCount(shop.orgId)).toBe(orders);
    expect(await lineCount(shop.orgId)).toBe(lines);
  });

  it("answers another company's product exactly like a product that doesn't exist", async () => {
    const theirs = await create({ customer_id: customerId, items: [{ product_id: othersOwnProduct, quantity: 1 }] });
    const missing = await create({ customer_id: customerId, items: [{ product_id: 2_000_000_000, quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text.replace(String(othersOwnProduct), "ID")).toBe(missing.content[0].text.replace("2000000000", "ID"));
  });
});

describe("one transaction", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rolls back the order when its lines fail to insert", async () => {
    const orders = await orderCount(shop.orgId);
    // Let everything run for real, but make the order_items insert fail, as
    // if the connection dropped right after the order row was written.
    const realQuery = Client.prototype.query;
    vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...args: any[]) { // any: pg's overloads
      if (typeof args[0] === "string" && args[0].includes("insert into order_items")) {
        return Promise.reject(new Error("connection lost secret-host.neon.tech"));
      }
      return (realQuery as any).apply(this, args);
    } as any);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await create({ customer_id: customerId, items: [{ product_id: products[0]!.product_id, quantity: 1 }] });
    expect(result.isError).toBe(true);
    // A failure that isn't a clear refusal: check before retrying.
    expect(result.content[0].text).toContain("call list_orders");
    expect(result.content[0].text).not.toContain("secret-host");
    vi.restoreAllMocks();
    expect(await orderCount(shop.orgId)).toBe(orders);
  });
});
