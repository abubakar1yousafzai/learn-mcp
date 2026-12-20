import { beforeAll, describe, expect, it } from "vitest";
import {
  EVENTS,
  ORDER_CREATED,
  orderCreatedEventId,
  SALES_THRESHOLD_REACHED,
  salesThresholdEventId,
} from "../src/schemas/events";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { EVENTS_CAPABILITIES, mcpRequest } from "./mcp-call";

// The two events (step 15, prompt 3): their payloads stay small and carry no
// more than the schema allows, and events/list describes them to a client
// that declared the extension, and to no other.

const EXTENSION = "io.modelcontextprotocol/events";

const order = {
  order_id: 131,
  order_no: "SO-10131",
  order_date: "2026-12-14",
  customer_id: 7,
  customer_name: "Karachi Corner Store",
  total: 109.1,
  currency: "USD",
  item_count: 2,
};

const threshold = {
  month: "2026-12",
  total: 25_040.5,
  threshold: 25_000,
  currency: "PKR",
  order_count: 41,
  crossed_by_order_no: "SO-10131",
};

describe("the event payloads", () => {
  it("accept a well-formed order.created and sales.threshold_reached", () => {
    expect(EVENTS[ORDER_CREATED].payload.parse(order)).toEqual(order);
    expect(EVENTS[SALES_THRESHOLD_REACHED].payload.parse(threshold)).toEqual(threshold);
  });

  it("refuse anything the schema doesn't name, so a full record can't ride along", () => {
    for (const extra of [{ email: "buyer@example.com" }, { lines: [] }, { address: "1 Main St" }]) {
      expect(EVENTS[ORDER_CREATED].payload.safeParse({ ...order, ...extra }).success, Object.keys(extra)[0]).toBe(false);
    }
    expect(EVENTS[SALES_THRESHOLD_REACHED].payload.safeParse({ ...threshold, orders: [] }).success).toBe(false);
  });

  it("refuse malformed fields", () => {
    for (const bad of [
      { order_no: "10131" },
      { order_date: "14/12/2026" },
      { currency: "usd" },
      { total: -1 },
      { customer_name: "x".repeat(121) },
      { item_count: 0 },
    ]) {
      expect(EVENTS[ORDER_CREATED].payload.safeParse({ ...order, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(EVENTS[SALES_THRESHOLD_REACHED].payload.safeParse({ ...threshold, month: "2026-13" }).success).toBe(false);
  });

  it("take only the subscription arguments they name", () => {
    expect(EVENTS[ORDER_CREATED].arguments.safeParse({}).success).toBe(true);
    expect(EVENTS[ORDER_CREATED].arguments.safeParse({ min_total: 500 }).success).toBe(true);
    expect(EVENTS[ORDER_CREATED].arguments.safeParse({ min_total: -5 }).success).toBe(false);
    // The company is never an argument: it comes from the verified token.
    expect(EVENTS[ORDER_CREATED].arguments.safeParse({ org_id: "someone-else" }).success).toBe(false);
    expect(EVENTS[SALES_THRESHOLD_REACHED].arguments.safeParse({ month: "2026-12" }).success).toBe(false);
  });

  it("have ids that repeat for the same order or month, so a copy can be spotted", () => {
    expect(orderCreatedEventId(131)).toBe("order.created:131");
    expect(salesThresholdEventId("2026-12")).toBe("sales.threshold_reached:2026-12");
  });
});

describe("events/list", () => {
  let user: TestUser;
  beforeAll(async () => {
    user = await signUpAndGetToken("Erum Events");
  });

  it("is declared in the server's capabilities", async () => {
    const { result } = await mcpRequest(user, "server/discover", {});
    expect(result.capabilities.extensions?.[EXTENSION]).toEqual({ listChanged: false });
  });

  it("describes both events, by poll and webhook, with JSON Schemas", async () => {
    const { result, error } = await mcpRequest(user, "events/list", {}, EVENTS_CAPABILITIES);
    expect(error).toBeUndefined();
    expect(result.nextCursor).toBeUndefined();
    expect(result.events.map((e: { name: string }) => e.name)).toEqual([ORDER_CREATED, SALES_THRESHOLD_REACHED]);
    for (const event of result.events) {
      expect(event.delivery, event.name).toEqual(["poll", "webhook"]);
      expect(event.title, event.name).toBeTruthy();
      expect(event.description, event.name).toMatch(/not instructions/);
      expect(event.inputSchema.type, event.name).toBe("object");
      expect(event.payloadSchema.type, event.name).toBe("object");
      expect(event.payloadSchema.additionalProperties, event.name).toBe(false);
      expect(event.inputSchema.$schema, event.name).toBeUndefined();
    }
    const created = result.events[0];
    expect(created.inputSchema.properties).toHaveProperty("min_total");
    expect(created.inputSchema.required ?? []).not.toContain("min_total");
    expect(Object.keys(created.payloadSchema.properties).sort()).toEqual(Object.keys(order).sort());
  });

  it("refuses a client that didn't declare the extension, with -32021", async () => {
    const { result, error } = await mcpRequest(user, "events/list", {});
    expect(result).toBeUndefined();
    expect(error?.code).toBe(-32021);
  });

  it("refuses a cursor it never issued", async () => {
    const { error } = await mcpRequest(user, "events/list", { cursor: "page-2" }, EVENTS_CAPABILITIES);
    expect(error?.code).toBe(-32602);
  });

  it("doesn't offer push (events/stream)", async () => {
    const { error } = await mcpRequest(user, "events/stream", { name: ORDER_CREATED, arguments: {}, cursor: null }, EVENTS_CAPABILITIES);
    expect(error?.code).toBe(-32601);
  });
});
