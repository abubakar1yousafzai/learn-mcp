import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { consumeEventMessage } from "../src/events/consume";
import { signWebhook } from "../src/events/webhook";
import { type EventMessage, ORDER_CREATED, SALES_THRESHOLD_REACHED } from "../src/schemas/events";
import { EVENTS_CAPABILITIES, mcpRequest } from "./mcp-call";
import { withEnterpriseOwnerDb, withOwnerDb } from "./owner-db";
import { type Company, expectNoTraceOf, type Pair, tool, twoCompanies } from "./tenancy/fixtures";

// Webhook delivery, end to end, with two companies on the two tiers (A on the
// shared database, B on its own; test/tenancy/fixtures.ts):
//
//   - one company's events reach only that company's webhook, and the other
//     company finds none of them by poll or list_recent_events;
//   - a duplicate delivery is ignored: the same queue message run again after
//     a crash (the event delivered but not yet marked published) sends no
//     second POST;
//   - a retry after a failed send is the same message (same webhook-id), so
//     the receiver can drop a repeat too.
//
// Nothing leaves the test. Every outgoing fetch is answered here: the DNS
// lookups (a public address, so the URL checks pass) and the webhook POSTs
// (recorded, and the verification challenge echoed). The publish to the
// events queue is captured, and the test runs the consumer itself, so the
// real queue never races it.

type Received = { host: string; webhookId: string; timestamp: string; signature: string; subscription: string; raw: string; body: any }; // any: JSON from the wire

let pair: Pair;
const received: Received[] = [];
let failNext = 0;
const secret = `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
const hookFor = (company: Company) => `${company.label.toLowerCase()}-stockroom.hooks.example.com`;
const atHook = (company: Company) => received.filter((r) => r.host === hookFor(company) && r.body?.eventId);
const envelope = (company: Company): EventMessage => ({
  tenant: { orgId: company.admin.orgId, userId: company.admin.userId, requestId: `test-${crypto.randomUUID()}` },
});
const consume = (company: Company) => consumeEventMessage(envelope(company), 1, async () => {});
const ownerDb = (company: Company) => (company.label === "A" ? withOwnerDb : withEnterpriseOwnerDb);

async function placeOrder(company: Company, order_date: string) {
  const result = await tool(company.admin, "create_order", {
    customer_id: company.only.customer_id,
    order_date,
    items: [{ product_id: company.only.product_id, quantity: 1 }],
  });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  return result.structuredContent as { order_id: number; order_no: string };
}

beforeAll(async () => {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const answer = url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34" }] : [];
      return Response.json({ Answer: answer });
    }
    if (url.hostname.endsWith(".hooks.example.com")) {
      const raw = await request.text();
      const body = JSON.parse(raw);
      if (body.type === "verification") return Response.json({ challenge: body.challenge });
      received.push({
        host: url.hostname,
        webhookId: request.headers.get("webhook-id") ?? "",
        timestamp: request.headers.get("webhook-timestamp") ?? "",
        signature: request.headers.get("webhook-signature") ?? "",
        subscription: request.headers.get("x-mcp-subscription-id") ?? "",
        raw,
        body,
      });
      if (failNext > 0) {
        failNext--;
        return new Response("busy", { status: 503 });
      }
      return new Response(null, { status: 204 });
    }
    return realFetch(input, init);
  });
  // Publishing is captured; each test runs the consumer itself.
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);

  pair = await twoCompanies();
  // Each company's admin subscribes to order.created at their own webhook.
  for (const company of [pair.a, pair.b]) {
    const { result, error } = await mcpRequest(
      company.admin,
      "events/subscribe",
      { name: ORDER_CREATED, arguments: {}, delivery: { mode: "webhook", url: `https://${hookFor(company)}/stockroom`, secret } },
      EVENTS_CAPABILITIES,
    );
    expect(error, JSON.stringify(error)).toBeUndefined();
    expect(result.id).toMatch(/^sub_/);
  }
}, 120_000);

afterAll(() => vi.restoreAllMocks());

describe.each([
  ["A (shared tier)", "B (dedicated database)", "a", "b"],
  ["B (dedicated database)", "A (shared tier)", "b", "a"],
] as const)("%s's events never reach %s", (_from, _to, ownerKey, otherKey) => {
  let order: { order_id: number; order_no: string };

  it("reach the company's own webhook, signed, and no other", async () => {
    const own = pair[ownerKey];
    const other = pair[otherKey];
    const otherBefore = atHook(other).length;
    order = await placeOrder(own, "2024-06-03");
    expect(await consume(own)).toBe("ack");

    const delivered = atHook(own).filter((r) => r.body.data.order_id === order.order_id);
    expect(delivered).toHaveLength(1);
    const hit = delivered[0]!;
    expect(hit.body).toMatchObject({ name: ORDER_CREATED, eventId: `${ORDER_CREATED}:${order.order_id}`, data: { order_no: order.order_no } });
    // Signed with the subscriber's secret, as Standard Webhooks asks.
    expect(hit.signature).toBe(await signWebhook(secret, hit.webhookId, Number(hit.timestamp), hit.raw));

    // The other company's webhook got nothing new, and nothing of this company.
    expect(atHook(other)).toHaveLength(otherBefore);
    expectNoTraceOf(own, received.filter((r) => r.host === hookFor(other)), `${other.label}'s webhook`);
  });

  it("and the other company doesn't find them by poll or list_recent_events", async () => {
    const own = pair[ownerKey];
    const other = pair[otherKey];
    const polled = await mcpRequest(other.admin, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: null, maxAgeMs: 86_400_000 }, EVENTS_CAPABILITIES);
    expect(polled.error, JSON.stringify(polled.error)).toBeUndefined();
    expectNoTraceOf(own, polled.result, `${other.label} polling`);
    expect(JSON.stringify(polled.result)).not.toContain(order.order_no);

    const listed = await tool(other.admin, "list_recent_events", { limit: 50 });
    expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
    expectNoTraceOf(own, listed, `${other.label} list_recent_events`);
    expect(JSON.stringify(listed)).not.toContain(order.order_no);

    // The owner does find it, the same event both ways.
    const mine = await tool(own.admin, "list_recent_events", { name: ORDER_CREATED, limit: 5 });
    expect(mine.structuredContent.events.map((e: { event_id: string }) => e.event_id)).toContain(`${ORDER_CREATED}:${order.order_id}`);
  });
});

describe("a duplicate delivery is ignored", () => {
  it("running the same message again, after a crash before marking, sends no second POST", async () => {
    const a = pair.a;
    const order = await placeOrder(a, "2024-06-04");
    expect(await consume(a)).toBe("ack");
    const eventId = `${ORDER_CREATED}:${order.order_id}`;
    expect(atHook(a).filter((r) => r.body.eventId === eventId)).toHaveLength(1);

    // As if the consumer died after the POST, before published_at was set:
    // the queue (at least once) or the sweeper hands the same work over again.
    await ownerDb(a)((db) => db.query("update event_outbox set published_at = null where org_id = $1 and event_id = $2", [a.admin.orgId, eventId]));
    expect(await consume(a)).toBe("ack");
    expect(await consume(a)).toBe("ack");

    // Still one POST: UserState's delivered note for this subscription and
    // event skipped it. And the event is marked published again.
    expect(atHook(a).filter((r) => r.body.eventId === eventId)).toHaveLength(1);
    const row = await ownerDb(a)(async (db) => (await db.query("select published_at from event_outbox where org_id = $1 and event_id = $2", [a.admin.orgId, eventId])).rows[0]);
    expect(row.published_at).not.toBeNull();
  });

  it("a retry after a failed send is the same message, with the same webhook-id", async () => {
    const b = pair.b;
    const order = await placeOrder(b, "2024-06-05");
    const eventId = `${ORDER_CREATED}:${order.order_id}`;

    failNext = 1; // the receiver is busy once
    expect(await consume(b)).toBe("retry");
    expect(await consume(b)).toBe("ack");
    // The sweeper's next pass finds nothing left to send.
    expect(await consume(b)).toBe("ack");

    const sends = atHook(b).filter((r) => r.body.eventId === eventId);
    expect(sends).toHaveLength(2); // the failed try and the retry, nothing more
    expect(sends[1]!.webhookId).toBe(sends[0]!.webhookId);
    expect(sends[1]!.body.eventId).toBe(sends[0]!.body.eventId);
  });

  it("a threshold event is written once per month, however many orders cross it", async () => {
    const a = pair.a;
    await tool(a.admin, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000, monthly_sales_target: 0.01 });
    await placeOrder(a, "2024-07-02");
    await placeOrder(a, "2024-07-09");
    const rows = await ownerDb(a)(async (db) =>
      (await db.query("select event_id from event_outbox where org_id = $1 and name = $2 and data ->> 'month' = '2024-07'", [a.admin.orgId, SALES_THRESHOLD_REACHED])).rows,
    );
    expect(rows).toEqual([{ event_id: `${SALES_THRESHOLD_REACHED}:2024-07` }]);
  });
});
