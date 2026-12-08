import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import ordersTableHtml from "../widgets/dist/orders-table.html";
import { listOrdersOutputSchema } from "../src/schemas/orders";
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

// Hosts cut tool results at about 150,000 characters and hand the widget
// something else instead (the build-mcp-app skill's payload budget). We stay
// under 130,000 with room to spare.
const RESULT_BUDGET = 130_000;

let shop: TestUser;
let tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
beforeAll(async () => {
  shop = await signUpAndGetToken("Wendy Widgets");
  await withOwnerDb((db) => seedCompany(db, shop.orgId));
  tools = (await rpc(shop.token, "tools/list")).message.result.tools;
});

const widgetOf = (name: string) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;

describe("tools and their widgets", () => {
  it("list_orders shows the orders table", () => {
    expect(widgetOf("list_orders")).toBe(ORDERS_TABLE);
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
