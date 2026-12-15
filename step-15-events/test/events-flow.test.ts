import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import { NEXT_STEP_META_KEY, type NextStep } from "../src/events/next-step";
import { ORDER_CREATED, SALES_THRESHOLD_REACHED } from "../src/schemas/events";
import { ORDERS_TABLE_URI, TASK_STATUS_URI } from "../src/widgets/resources";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool, EVENTS_CAPABILITIES, mcpRequest, TASKS_CAPABILITIES } from "./mcp-call";
import { withOwnerDb } from "./owner-db";
import { rpc } from "./tenancy/fixtures";

// The example flow (step 15, prompt 5): from an event to what the user sees,
// played the way a client and its model would.
//
//   1. A manager's client polls the company's events (or receives them by
//      webhook; the events are the same).
//   2. An order is placed. order.created arrives with a suggested next step:
//      list_orders for that customer and day, the tool behind the orders
//      table widget. The model calls it, and the new order is in the table.
//   3. That order takes May 2024 over the company's monthly target.
//      sales.threshold_reached arrives, suggesting generate_sales_report for
//      the month, to offer first. The user says yes, and the report starts as
//      an MCP task, the tool behind the TaskStatus widget.
//   4. The sales-events skill tells the model all of this in words.

let manager: TestUser;
let customerId: number;
let productId: number;

const poll = (name: string, cursor: string | null) => mcpRequest(manager, "events/poll", { name, arguments: {}, cursor }, EVENTS_CAPABILITIES);
const nextStep = (event: { _meta?: Record<string, unknown> }) => event._meta?.[NEXT_STEP_META_KEY] as NextStep;

beforeAll(async () => {
  manager = await signUpAndGetToken("Fatima Flow");
  await withOwnerDb(async (db) => {
    await seedCompany(db, manager.orgId);
    customerId = (await db.query("select customer_id from customers where org_id = $1 order by customer_id limit 1", [manager.orgId])).rows[0].customer_id;
    productId = (await db.query("select product_id from products where org_id = $1 order by product_id limit 1", [manager.orgId])).rows[0].product_id;
  });
  // A target any order reaches. May 2024 has no sample orders, so the order
  // below is the one that crosses it.
  const saved = await callTool(manager, "update_company_settings", {
    currency: "USD",
    fiscal_year_start_month: 1,
    sales_threshold: 1000,
    monthly_sales_target: 0.01,
  });
  expect(saved.isError, saved.content?.[0]?.text).not.toBe(true);
});

describe("the example flow: an event leads to a widget, and to a report task", () => {
  let orderCursor: string;
  let thresholdCursor: string;
  let order: { order_id: number; order_no: string };

  it("1. the client starts polling from now", async () => {
    orderCursor = (await poll(ORDER_CREATED, null)).result.cursor;
    thresholdCursor = (await poll(SALES_THRESHOLD_REACHED, null)).result.cursor;
    expect(orderCursor).toBeTruthy();
    expect(thresholdCursor).toBeTruthy();
  });

  it("2. order.created suggests list_orders, and calling it shows the new order in the orders table", async () => {
    order = (await callTool(manager, "create_order", { customer_id: customerId, order_date: "2024-05-10", items: [{ product_id: productId, quantity: 2 }] }))
      .structuredContent;

    const { result } = await poll(ORDER_CREATED, orderCursor);
    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    const step = nextStep(event);
    expect(step).toEqual({
      tool: "list_orders",
      arguments: { customer_id: customerId, from: "2024-05-10", to: "2024-05-10" },
      shows: expect.stringMatching(/orders table/),
      ask_first: false,
      why: expect.stringContaining(order.order_no),
    });

    // The model makes the suggested call as it stands.
    const shown = await callTool(manager, step.tool, step.arguments);
    expect(shown.isError, shown.content?.[0]?.text).not.toBe(true);
    expect(shown.structuredContent.orders.map((o: { order_id: number }) => o.order_id)).toContain(order.order_id);
  });

  it("3. sales.threshold_reached suggests the month's report, to offer first, and it starts as a task", async () => {
    const { result } = await poll(SALES_THRESHOLD_REACHED, thresholdCursor);
    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    expect(event.data).toMatchObject({ month: "2024-05", crossed_by_order_no: order.order_no });
    const step = nextStep(event);
    expect(step).toMatchObject({ tool: "generate_sales_report", arguments: { end_month: "2024-05", months: 1 }, ask_first: true });

    // ask_first: the model offers it; here the user said yes.
    const started = await mcpRequest(manager, "tools/call", { name: step.tool, arguments: step.arguments }, TASKS_CAPABILITIES);
    expect(started.error, JSON.stringify(started.error)).toBeUndefined();
    expect(started.result).toMatchObject({ resultType: "task", status: "working" });
  });

  it("the suggested tools are the ones behind the two widgets", async () => {
    const { result } = await mcpRequest(manager, "tools/list", {});
    const meta = (name: string) => result.tools.find((tool: { name: string }) => tool.name === name)?._meta;
    expect(meta("list_orders")?.ui?.resourceUri).toBe(ORDERS_TABLE_URI);
    expect(meta("generate_sales_report")?.ui?.resourceUri).toBe(TASK_STATUS_URI);
  });

  it("4. the sales-events skill is served, and names only tools the server has", async () => {
    const uri = "skill://stockroom/sales-events/SKILL.md";
    const listed = (await rpc(manager.token, "skills/list", {})).message.result.skills;
    expect(listed.map((skill: { uri: string }) => skill.uri)).toContain(uri);

    const text: string = (await rpc(manager.token, "resources/read", { uri }, uri)).message.result.contents[0].text;
    expect(text.startsWith("---\nname: sales-events\n")).toBe(true);
    expect(text).toContain(NEXT_STEP_META_KEY);

    const tools = new Set((await mcpRequest(manager, "tools/list", {})).result.tools.map((tool: { name: string }) => tool.name));
    // Argument and field names in backticks, not tools.
    const notTools = new Set(["order_id", "customer_id", "order_date", "end_month", "ask_first", "run_id"]);
    const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]!).filter((name) => !notTools.has(name));
    expect(named).toEqual(expect.arrayContaining(["list_orders", "generate_sales_report", "get_sales_summary", "list_recent_events"]));
    for (const name of named) expect(tools.has(name), `${name} is named in the skill but is not a tool`).toBe(true);
  });
});
