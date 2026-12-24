import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import { listOrdersOutputSchema } from "../src/schemas/orders";
import { createdOrderSchema, orderFormOutputSchema, salesSummaryOutputSchema } from "../src/schemas/sales";
import { reportSizeToConfirmSchema, reportStartedSchema, reportStatusResultSchema } from "../src/schemas/report-status";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";
import { rpc } from "./tenancy/fixtures";

// The MCP Apps contract, from the outside, as a host sees it:
// - a tool names its widget in _meta.ui.resourceUri;
// - every named widget can be read as a resource with the MCP Apps mime type;
// - the page is self-contained, and the same for everyone;
// - the tool's structured result is what the widget expects, and small.

const MIME = "text/html;profile=mcp-app";
const ORDERS_TABLE = "ui://stockroom/orders-table.html";
const SALES_CHART = "ui://stockroom/sales-chart.html";
const ORDER_FORM = "ui://stockroom/order-form.html";
const TASK_STATUS = "ui://stockroom/task-status.html";
const DASHBOARD = "ui://stockroom/dashboard.html";
const PLAN = "ui://stockroom/plan.html";

// Hosts cut tool results at about 150,000 characters and hand the widget
// something else instead (the build-mcp-app skill's payload budget). We stay
// under 130,000 with room to spare.
const RESULT_BUDGET = 130_000;

let shop: TestUser;
let tools: { name: string; description: string; _meta?: { ui?: { resourceUri?: string } } }[];
beforeAll(async () => {
  shop = await signUpAndGetToken("Wendy Widgets");
  await withOwnerDb((db) => seedCompany(db, shop.orgId));
  tools = (await rpc(shop.token, "tools/list")).message.result.tools;
});

const widgetOf = (name: string) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;

describe("tools and their widgets", () => {
  it("list_orders shows the orders table, get_sales_summary the chart, open_order_form the form", () => {
    expect(widgetOf("list_orders")).toBe(ORDERS_TABLE);
    expect(widgetOf("get_sales_summary")).toBe(SALES_CHART);
    expect(widgetOf("open_order_form")).toBe(ORDER_FORM);
  });

  it("show_dashboard shows the dashboard", () => {
    expect(widgetOf("show_dashboard")).toBe(DASHBOARD);
  });

  it("generate_sales_report shows the task status card; get_report_status stays text only", () => {
    expect(widgetOf("generate_sales_report")).toBe(TASK_STATUS);
    expect(widgetOf("get_report_status")).toBeUndefined();
  });

  it("get_my_plan shows the plan card (step 20); upgrade_plan has no widget, so no checkout is ever inside one", () => {
    expect(widgetOf("get_my_plan")).toBe(PLAN);
    expect(widgetOf("upgrade_plan")).toBeUndefined();
  });

  it("create_order has no widget of its own: the form calls it", () => {
    expect(widgetOf("create_order")).toBeUndefined();
  });

  it("every widget a tool names can be read, as an MCP App page", async () => {
    const uris = [...new Set(tools.map((t) => t._meta?.ui?.resourceUri).filter((uri) => uri !== undefined))];
    expect(uris.length).toBeGreaterThan(0);
    for (const uri of uris) {
      const { status, message } = await rpc(shop.token, "resources/read", { uri }, uri);
      expect(status, uri).toBe(200);
      const [content] = message.result.contents;
      expect(content.uri).toBe(uri);
      expect(content.mimeType).toBe(MIME);
      expect(content.text).toMatch(/^<!doctype html>/i);
      // Nothing to fetch from elsewhere: the iframe would block it.
      expect(content.text).not.toMatch(/<script[^>]*\ssrc=/i);
      expect(content.text).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
    }
  });

  it("lists the widgets as resources, asking for no outside origins", async () => {
    const { message } = await rpc(shop.token, "resources/list");
    const listed = message.result.resources.find((r: { uri: string }) => r.uri === ORDERS_TABLE);
    expect(listed).toMatchObject({ mimeType: MIME, _meta: { ui: { prefersBorder: true } } });
    // No csp: the host's default blocks every other origin, which is what we want.
    expect(listed._meta.ui.csp).toBeUndefined();
  });

  it("describes each widget by what it shows and which screen fits otherwise", async () => {
    const { message } = await rpc(shop.token, "resources/list");
    const widgets: { uri: string; description: string }[] = message.result.resources.filter((r: { uri: string }) => r.uri.startsWith("ui://"));
    expect(widgets.map((w) => w.uri).sort()).toEqual([DASHBOARD, ORDER_FORM, ORDERS_TABLE, SALES_CHART, TASK_STATUS, PLAN].sort());
    for (const { uri, description } of widgets) {
      expect(description, uri).toMatch(/\buse the (sales chart|orders table)\b/);
      expect(description, uri).toMatch(/Shown with [a-z_]+\.$/);
    }
  });

  it("serves exactly the built page, with no company data in it", async () => {
    const { message } = await rpc(shop.token, "resources/read", { uri: ORDERS_TABLE }, ORDERS_TABLE);
    const html: string = message.result.contents[0].text;
    expect(html).toBe(ordersTableHtml);
    expect(html).not.toContain(shop.orgId);
  });
});

describe("list_orders results for the orders table", () => {
  it("match the schema the widget checks them against", async () => {
    const { message } = await rpc(shop.token, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    const parsed = listOrdersOutputSchema.safeParse(message.result.structuredContent);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.orders.length).toBe(20);
  });

  it("stay well inside a host's size limit, even at the largest page", async () => {
    const { message } = await rpc(shop.token, "tools/call", { name: "list_orders", arguments: { limit: 50 } }, "list_orders");
    expect(message.result.structuredContent.orders).toHaveLength(50);
    const size = JSON.stringify(message.result).length;
    expect(size).toBeLessThan(RESULT_BUDGET);
  });

  it("page on with the arguments the widget sends: the same filters plus next_cursor", async () => {
    const first = { from: "2024-01-01", limit: 10 };
    const page1 = (await rpc(shop.token, "tools/call", { name: "list_orders", arguments: first }, "list_orders")).message.result;
    const cursor = page1.structuredContent.next_cursor;
    expect(cursor).toBeTypeOf("string");
    const page2 = (await rpc(shop.token, "tools/call", { name: "list_orders", arguments: { ...first, cursor } }, "list_orders"))
      .message.result;
    expect(page2.isError).not.toBe(true);
    const ids = (page: any) => page.structuredContent.orders.map((o: { order_id: number }) => o.order_id); // any: tool result
    expect(ids(page2).some((id: number) => ids(page1).includes(id))).toBe(false);
  });
});

// A tool call as the widget makes it: app.callServerTool reaches the server
// as an ordinary tools/call with the user's own token, so the same call here
// is what the host forwards.
const call = async (name: string, args: Record<string, unknown>) =>
  (await rpc(shop.token, "tools/call", { name, arguments: args }, name)).message.result;

// The model picks a tool, and so a screen, from the descriptions alone. Each
// widget tool says which screen it shows and which requests it is for, and
// points the other requests to the tool that fits them. This can't prove the
// model chooses well (that is a manual check in each client, and an eval from
// step 17); it stops a later edit from quietly removing a signpost.
describe("descriptions that steer the model to the right screen", () => {
  const description = (name: string) => tools.find((t) => t.name === name)?.description ?? "";

  it.each([
    ["show_dashboard", /\bdashboard\b/i, ["get_sales_summary", "list_orders", "open_order_form"]],
    ["list_orders", /\btable\b/i, ["get_sales_summary", "show_dashboard", "open_order_form"]],
    ["get_sales_summary", /\bchart\b/i, ["show_dashboard", "list_orders"]],
    ["open_order_form", /\bform\b/i, ["create_order", "list_orders"]],
  ] as const)("%s names its screen and points elsewhere for other requests", (name, screen, others) => {
    expect(description(name)).toMatch(screen);
    for (const other of others) expect(description(name)).toContain(other);
  });

  it("create_order sends anything short of a confirmed, complete order to the form", () => {
    expect(description("create_order")).toContain("open_order_form");
  });

  it("the text-only question tool hands trends, rankings and orders to the chart and the table", () => {
    const text = description("answer_business_question");
    expect(text).toContain("get_sales_summary");
    expect(text).toContain("list_orders");
    expect(text).not.toMatch(/use it whenever/i);
  });
});

describe("get_sales_summary results for the sales chart", () => {
  it.each(["month", "product", "customer"])("match the chart's schema when grouped by %s, at the largest size", async (group_by) => {
    const result = await call("get_sales_summary", { group_by, limit: 36 });
    expect(salesSummaryOutputSchema.safeParse(result.structuredContent).success).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(RESULT_BUDGET);
  });

  it("regroup with the arguments the chart sends: same dates, a new group_by", async () => {
    const month = await call("get_sales_summary", { group_by: "month", from: "2026-01-01", to: "2026-06-30" });
    const product = await call("get_sales_summary", { group_by: "product", from: "2026-01-01", to: "2026-06-30" });
    // Same period, so the same totals however it is grouped.
    expect(product.structuredContent.totals).toEqual(month.structuredContent.totals);
    expect(product.structuredContent.group_by).toBe("product");
  });
});

describe("open_order_form and the order form's call to create_order", () => {
  it("gives the form the company's customers and products, small enough for any host", async () => {
    const result = await call("open_order_form", {});
    const parsed = orderFormOutputSchema.safeParse(result.structuredContent);
    expect(parsed.success).toBe(true);
    expect(parsed.data!.customers.length).toBeGreaterThan(0);
    expect(parsed.data!.products.length).toBeGreaterThan(0);
    expect(parsed.data!.prefill).toEqual({ customer_id: null, items: [] });
    expect(JSON.stringify(result).length).toBeLessThan(RESULT_BUDGET);
    // The text answer lists the same ids, for a chat that shows no form.
    expect(result.content[0].text).toContain(`customer ${parsed.data!.customers[0]!.id}`);
  });

  it("starts filled in with the customer and products asked for, dropping ids that don't exist", async () => {
    const { customers, products } = (await call("open_order_form", {})).structuredContent;
    const result = await call("open_order_form", {
      customer_id: customers[0].id,
      items: [
        { product_id: products[0].id, quantity: 3 },
        { product_id: 2_000_000_000, quantity: 1 },
      ],
    });
    expect(result.structuredContent.prefill).toEqual({
      customer_id: customers[0].id,
      items: [{ product_id: products[0].id, quantity: 3 }],
    });
  });

  it("saves nothing: the order is made only by the form's create_order call", async () => {
    const before = (await call("list_orders", { limit: 1 })).structuredContent.orders[0].order_id;
    await call("open_order_form", {});
    const after = (await call("list_orders", { limit: 1 })).structuredContent.orders[0].order_id;
    expect(after).toBe(before);
  });

  it("creates the order from the ids the form offers, with a result the form understands", async () => {
    const { customers, products } = (await call("open_order_form", {})).structuredContent;
    const result = await call("create_order", {
      customer_id: customers[0].id,
      items: [
        { product_id: products[0].id, quantity: 2 },
        { product_id: products[1].id, quantity: 1 },
      ],
    });
    expect(result.isError).not.toBe(true);
    const parsed = createdOrderSchema.safeParse(result.structuredContent);
    expect(parsed.success).toBe(true);
    // Charged the list prices the form showed.
    const price = (id: number) => products.find((p: { id: number }) => p.id === id).list_price;
    expect(parsed.data!.total).toBeCloseTo(2 * price(products[0].id) + price(products[1].id), 2);
  });

  it("shows the server's own reason when the form's order is refused", async () => {
    const { customers } = (await call("open_order_form", {})).structuredContent;
    const result = await call("create_order", { customer_id: customers[0].id, items: [{ product_id: 2_000_000_000, quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.length).toBeGreaterThan(0);
  });
});

describe("generate_sales_report results for the task status card", () => {
  const call = async (name: string, args: Record<string, unknown>) =>
    (await rpc(shop.token, "tools/call", { name, arguments: args }, name)).message.result;

  it("starts with a run id the card can follow, and get_report_status answers in the shape the card reads", async () => {
    const started = await call("generate_sales_report", { end_month: "2026-11" });
    const parsed = reportStartedSchema.safeParse(started.structuredContent);
    expect(parsed.success, JSON.stringify(started)).toBe(true);

    // What the card asks on each poll: the same run id, nothing else.
    for (let i = 0; i < 60; i++) {
      const status = await call("get_report_status", { run_id: parsed.data!.run_id });
      const report = reportStatusResultSchema.parse(status.structuredContent).report!;
      expect(report.run_id).toBe(parsed.data!.run_id);
      if (report.finished) {
        expect(report.status).toBe("awaiting_approval");
        expect(report.totals?.orders).toBeGreaterThan(0);
        expect(JSON.stringify(status).length).toBeLessThan(RESULT_BUDGET);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("The report never finished.");
  });

  it("asks first for a report over 12 months, in the shape the card reads", async () => {
    const result = await call("generate_sales_report", { end_month: "2026-11", months: 24 });
    expect(reportSizeToConfirmSchema.safeParse(result.structuredContent).success, JSON.stringify(result)).toBe(true);
  });
});
