import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { encodeCursor } from "../src/events/store";
import { ORDER_CREATED, SALES_THRESHOLD_REACHED } from "../src/schemas/events";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool, EVENTS_CAPABILITIES, mcpRequest } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// Emitting events (step 15, prompt 4): create_order writes order.created, and
// sales.threshold_reached when a month reaches the company's target, into
// the outbox in the order's own transaction; the events queue's consumer
// then marks them published. events/poll and list_recent_events read them
// back, for the caller's company only. Webhook delivery, duplicates and
// cross-company delivery are in test/events-delivery.test.ts.

let shop: TestUser;
let other: TestUser;
let customerId: number;
let productId: number;

type OutboxRow = { event_id: string; name: string; data: Record<string, unknown>; actor_user_id: string; published_at: Date | null };

// The company's outbox, read as the owner (not through the code under test).
const outbox = (orgId: string) =>
  withOwnerDb(
    async (db) =>
      (await db.query<OutboxRow>("select event_id, name, data, actor_user_id, published_at from event_outbox where org_id = $1 order by seq", [orgId]))
        .rows,
  );

const order = (date: string, quantity = 1, product = productId) =>
  callTool(shop, "create_order", { customer_id: customerId, order_date: date, items: [{ product_id: product, quantity }] });

const poll = (user: TestUser, params: Record<string, unknown>) => mcpRequest(user, "events/poll", params, EVENTS_CAPABILITIES);

beforeAll(async () => {
  shop = await signUpAndGetToken("Ema Emit");
  other = await signUpAndGetToken("Olu Other");
  await withOwnerDb(async (db) => {
    await seedCompany(db, shop.orgId);
    await seedCompany(db, other.orgId);
    customerId = (await db.query("select customer_id from customers where org_id = $1 order by customer_id limit 1", [shop.orgId])).rows[0].customer_id;
    productId = (await db.query("select product_id from products where org_id = $1 order by product_id limit 1", [shop.orgId])).rows[0].product_id;
  });
  // Settings with a currency, and no monthly target yet.
  const saved = await callTool(shop, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 5000 });
  expect(saved.isError, saved.content?.[0]?.text).not.toBe(true);
});

describe("order.created", () => {
  it("is written with the order, with a small payload in the company's currency", async () => {
    const result = await order("2026-11-30", 2);
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    const created = result.structuredContent;

    const row = (await outbox(shop.orgId)).find((r) => r.event_id === `order.created:${created.order_id}`);
    expect(row).toBeDefined();
    expect(row!.name).toBe(ORDER_CREATED);
    expect(row!.actor_user_id).toBe(shop.userId);
    expect(row!.data).toEqual({
      order_id: created.order_id,
      order_no: created.order_no,
      order_date: "2026-11-30",
      customer_id: customerId,
      customer_name: created.customer,
      total: created.total,
      currency: "PKR",
      item_count: 1,
    });
  });

  it("is not written for an order that was refused and rolled back", async () => {
    const before = (await outbox(shop.orgId)).length;
    const refused = await order("2026-11-30", 1, 999_999);
    expect(refused.isError).toBe(true);
    expect((await outbox(shop.orgId)).length).toBe(before);
  });

  it("is marked published by the events queue's consumer", async () => {
    await vi.waitFor(
      async () => {
        const rows = await outbox(shop.orgId);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => r.published_at !== null)).toBe(true);
      },
      { timeout: 60_000, interval: 1000 },
    );
  });

  it("is written in the order's company only", async () => {
    expect(await outbox(other.orgId)).toEqual([]);
  });
});

describe("sales.threshold_reached", () => {
  // March 2024 has no sample orders, so the month's total is only ours.
  it("is not written while the company has no target", async () => {
    await order("2024-02-10");
    expect((await outbox(shop.orgId)).filter((r) => r.name === SALES_THRESHOLD_REACHED)).toEqual([]);
  });

  it("is written once when a month reaches the target, and not again that month", async () => {
    const target = await callTool(shop, "update_company_settings", { monthly_sales_target: 0.01 });
    expect(target.isError, target.content?.[0]?.text).not.toBe(true);
    expect(target.structuredContent.settings.monthly_sales_target).toBe(0.01);

    const first = (await order("2024-03-05")).structuredContent;
    await order("2024-03-20");

    const reached = (await outbox(shop.orgId)).filter((r) => r.name === SALES_THRESHOLD_REACHED);
    expect(reached).toHaveLength(1);
    expect(reached[0]!.event_id).toBe("sales.threshold_reached:2024-03");
    expect(reached[0]!.data).toEqual({
      month: "2024-03",
      total: first.total,
      threshold: 0.01,
      currency: "PKR",
      order_count: 1,
      crossed_by_order_no: first.order_no,
    });
  });

  it("is not written for a month still below the target", async () => {
    await callTool(shop, "update_company_settings", { monthly_sales_target: 999_999_999 });
    await order("2024-04-05");
    expect((await outbox(shop.orgId)).some((r) => r.event_id === "sales.threshold_reached:2024-04")).toBe(false);
  });

  it("can be turned off with null", async () => {
    const off = await callTool(shop, "update_company_settings", { monthly_sales_target: null });
    expect(off.structuredContent.settings.monthly_sales_target).toBeNull();
  });
});

describe("events/poll", () => {
  it("starts from now with a null cursor, then returns what happens after it", async () => {
    const start = await poll(shop, { name: ORDER_CREATED, arguments: {}, cursor: null });
    expect(start.error).toBeUndefined();
    expect(start.result).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30000 });

    const made = (await order("2026-11-29", 3)).structuredContent;
    const next = await poll(shop, { name: ORDER_CREATED, arguments: {}, cursor: start.result.cursor });
    expect(next.result.events).toHaveLength(1);
    expect(next.result.events[0]).toMatchObject({ eventId: `order.created:${made.order_id}`, name: ORDER_CREATED, data: { order_id: made.order_id } });
    expect(Date.parse(next.result.events[0].timestamp)).not.toBeNaN();

    // Polling again from the new cursor: nothing new.
    const again = await poll(shop, { name: ORDER_CREATED, arguments: {}, cursor: next.result.cursor });
    expect(again.result.events).toEqual([]);
  });

  it("replays with maxAgeMs, filters by min_total, and pages with maxEvents", async () => {
    const all = await poll(shop, { name: ORDER_CREATED, arguments: {}, cursor: null, maxAgeMs: 3_600_000 });
    expect(all.result.events.length).toBeGreaterThanOrEqual(5);
    const totals: number[] = all.result.events.map((e: { data: { total: number } }) => e.data.total);
    const max = Math.max(...totals);

    const big = await poll(shop, { name: ORDER_CREATED, arguments: { min_total: max }, cursor: null, maxAgeMs: 3_600_000 });
    expect(big.result.events.length).toBeGreaterThan(0);
    expect(big.result.events.every((e: { data: { total: number } }) => e.data.total >= max)).toBe(true);

    const page = await poll(shop, { name: ORDER_CREATED, arguments: {}, cursor: null, maxAgeMs: 3_600_000, maxEvents: 2 });
    expect(page.result.events).toHaveLength(2);
    expect(page.result).toMatchObject({ hasMore: true, nextPollMs: 0 });
    const rest = await poll(shop, { name: ORDER_CREATED, arguments: {}, cursor: page.result.cursor, maxAgeMs: 3_600_000 });
    expect(rest.result.events[0].eventId).not.toBe(page.result.events[1].eventId);
    expect(page.result.events.length + rest.result.events.length).toBe(all.result.events.length);
  });

  it("shows another company none of these events", async () => {
    const seen = await poll(other, { name: ORDER_CREATED, arguments: {}, cursor: null, maxAgeMs: 3_600_000 });
    expect(seen.error).toBeUndefined();
    expect(seen.result.events).toEqual([]);
  });

  it("refuses a made-up cursor, unknown arguments, and a client without the extension", async () => {
    expect((await poll(shop, { name: ORDER_CREATED, arguments: {}, cursor: "abc" })).error?.code).toBe(-32602);
    expect((await poll(shop, { name: ORDER_CREATED, arguments: { org_id: other.orgId }, cursor: null })).error?.code).toBe(-32602);
    expect((await mcpRequest(shop, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: null })).error?.code).toBe(-32021);
  });
});

describe("list_recent_events (the fallback tool)", () => {
  it("lists the newest first, then only what is new since its cursor", async () => {
    const first = await callTool(shop, "list_recent_events", { limit: 3 });
    expect(first.isError, first.content?.[0]?.text).not.toBe(true);
    const listed = first.structuredContent;
    expect(listed.events.length).toBeGreaterThan(0);
    expect(listed.has_more).toBe(false);
    expect(listed.truncated).toBe(false);
    // Newest first, each with its next step.
    const times = listed.events.map((e: { timestamp: string }) => e.timestamp);
    expect([...times].sort().reverse()).toEqual(times);
    for (const event of listed.events) expect(event.next_step.tool).toMatch(/^(list_orders|generate_sales_report)$/);

    // Nothing new yet.
    const none = await callTool(shop, "list_recent_events", { after_cursor: listed.cursor });
    expect(none.structuredContent.events).toEqual([]);
    expect(none.content[0].text).toMatch(/No new events/);

    // One order later, exactly its event, oldest first.
    const placed = (await order("2026-11-29")).structuredContent;
    const since = await callTool(shop, "list_recent_events", { after_cursor: listed.cursor, name: ORDER_CREATED });
    expect(since.structuredContent.events.map((e: { event_id: string }) => e.event_id)).toEqual([`order.created:${placed.order_id}`]);
    expect(since.structuredContent.events[0].next_step).toMatchObject({ tool: "list_orders", ask_first: false });
    expect(since.content[0].text).toContain(placed.order_no);
  });

  it("pages with has_more when more events wait, and flags a cursor older than 30 days", async () => {
    // A cursor from before the company's first event: every event, one a page.
    const fromStart = encodeCursor({ seq: 0, at: Date.now() });
    const page1 = (await callTool(shop, "list_recent_events", { after_cursor: fromStart, limit: 1 })).structuredContent;
    expect(page1.events).toHaveLength(1);
    expect(page1.has_more).toBe(true);
    const page2 = (await callTool(shop, "list_recent_events", { after_cursor: page1.cursor, limit: 1 })).structuredContent;
    expect(page2.events).toHaveLength(1);
    expect(page2.events[0].event_id).not.toBe(page1.events[0].event_id);

    const old = encodeCursor({ seq: 0, at: Date.now() - 31 * 24 * 60 * 60 * 1000 });
    expect((await callTool(shop, "list_recent_events", { after_cursor: old, limit: 1 })).structuredContent.truncated).toBe(true);
  });

  it("refuses a cursor it didn't make, and shows another company nothing", async () => {
    const bad = await callTool(shop, "list_recent_events", { after_cursor: "not-a-cursor" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/isn't a cursor/);

    const theirs = await callTool(other, "list_recent_events", { limit: 50 });
    expect(theirs.isError, theirs.content?.[0]?.text).not.toBe(true);
    expect(theirs.structuredContent.events).toEqual([]);
  });
});

describe("events/subscribe checks the webhook before storing anything", () => {
  const secret = `whsec_${btoa("s".repeat(32))}`;
  const subscribe = (url: string, s = secret) =>
    mcpRequest(shop, "events/subscribe", { name: ORDER_CREATED, arguments: {}, delivery: { mode: "webhook", url, secret: s } }, EVENTS_CAPABILITIES);

  it.each([
    ["http://hooks.example.com/x", /https/],
    ["https://127.0.0.1/x", /IP address/],
    ["https://localhost/x", /local name/],
    ["https://metadata.internal/x", /local name/],
  ])("refuses %s", async (url, reason) => {
    const { error } = await subscribe(url);
    expect(error?.code).toBe(-32602);
    expect(error?.message).toMatch(reason);
  });

  it("refuses a secret that isn't whsec_ and 24 to 64 bytes", async () => {
    expect((await subscribe("https://hooks.example.com/x", "plain-secret")).error?.code).toBe(-32602);
  });

  it("left no subscriber behind", async () => {
    const rows = await withOwnerDb(async (db) => (await db.query("select * from event_subscribers where org_id = $1", [shop.orgId])).rows);
    expect(rows).toEqual([]);
  });
});
