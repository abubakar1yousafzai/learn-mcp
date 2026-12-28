import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { MCP_URL, signUpAndGetToken, type TestUser } from "./auth-helpers";

// Every /mcp call needs an access token. One signed-in user, created through
// the real OAuth flow, makes the calls in this file.
let user: TestUser;
beforeAll(async () => {
  user = await signUpAndGetToken();
});

const PROTOCOL_VERSION = "2026-07-28";

// Since 2026-07-28 there is no initialize handshake: the version and client
// details travel with every request.
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// Sends one JSON-RPC request through the Worker's real fetch handler, exactly
// as a client would over Streamable HTTP. A request that names one thing (a
// tool) repeats that name in the Mcp-Name header.
async function rpc(method: string, params: Record<string, unknown> = {}, name?: string): Promise<any> { // any: raw JSON-RPC from the wire
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      // A real client always sends Host; the MCP handler checks it on localhost.
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name === undefined ? {} : { "mcp-name": name }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  // The response may come back as plain JSON or as a one-event SSE stream.
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return JSON.parse(
      text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join(""),
    );
  }
  return JSON.parse(text);
}

describe("tool contract", () => {
  it("advertises a title, an output schema and the right annotations for every tool", async () => {
    const message = await rpc("tools/list");
    const tools = Object.fromEntries(message.result.tools.map((t: any) => [t.name, t]));
    // Stockroom Inventory: the company and member tools (instruction 3), the
    // inventory tools (instruction 4) and the two that only open a screen
    // (instruction 5: open_reorder_form, show_inventory_dashboard).
    expect(Object.keys(tools).sort()).toEqual([
      "add_return_rules_document",
      "approve_purchase_order",
      "cancel_purchase_order",
      "create_purchase_order",
      "find_products",
      "get_company_settings",
      "get_purchase_order",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_purchase_orders",
      "list_stock_levels",
      "list_suppliers",
      "open_reorder_form",
      "receive_purchase_order",
      "record_stock_movement",
      "reject_purchase_order",
      "remove_member",
      "search_return_rules",
      "show_inventory_dashboard",
      "update_company_settings",
      "upsert_product",
      "upsert_supplier",
    ]);

    // The tools that write, and how. Every other tool only reads: safe to run
    // without asking.
    //   invite_member            adds a pending invitation; again returns the same one
    //   update_company_settings  replaces the old values; the same values twice is the same
    //   remove_member            takes access away; again changes nothing more
    //   record_stock_movement    adds a movement; the same idempotency key records once
    //   create_purchase_order    each call is a new order
    //   receive_purchase_order   adds the delivery once; again records nothing
    //   approve/reject/cancel    commit or end an order; again is refused, changing nothing
    //   upsert_product           by SKU; the same values twice is the same
    //   upsert_supplier          without an id each call adds a supplier
    //   add_return_rules_document  replaces a document's rules
    const add = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const addEachTime = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    const destructive = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
    const writes: Record<string, object> = {
      invite_member: add,
      update_company_settings: destructive,
      remove_member: destructive,
      record_stock_movement: add,
      create_purchase_order: addEachTime,
      receive_purchase_order: add,
      approve_purchase_order: destructive,
      reject_purchase_order: destructive,
      cancel_purchase_order: destructive,
      upsert_product: add,
      upsert_supplier: addEachTime,
      add_return_rules_document: destructive,
    };
    for (const tool of Object.values<any>(tools)) { // any: tools/list from the wire
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeTruthy();
      expect(tool.annotations, tool.name).toEqual(
        writes[tool.name] ?? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      );
    }
    // No tool takes SQL, or a company or user: the company comes from the token.
    for (const tool of Object.values<any>(tools)) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      for (const banned of ["sql", "query", "org_id", "orgId", "company", "user_id", "userId"]) {
        expect(fields, tool.name).not.toContain(banned);
      }
    }
  });

  // Clients check a tool's input against its JSON Schema with their own regex
  // engine, and ChatGPT's connector is Python, whose `re` has no \p{...}
  // classes, no lookbehind of varying length and no \k<name>. One such
  // "pattern" in step 10 made ChatGPT refuse the whole tools/list. Keep every
  // pattern to the syntax both JavaScript and Python read alike; stricter
  // checks belong in a refine, which stays on the server.
  it("uses only regex patterns every client can compile", async () => {
    const message = await rpc("tools/list");
    const patterns: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "pattern" && typeof value === "string") patterns.push(value);
          else walk(value);
        }
      }
    };
    for (const tool of message.result.tools) walk(tool.inputSchema);
    for (const pattern of patterns) {
      expect(pattern, pattern).not.toMatch(/\\[pP]\{|\(\?<[=!]|\\k</);
      expect(() => new RegExp(pattern), pattern).not.toThrow(); // and valid without the u flag
    }
  });

  it("returns structured content and a short text summary from every tool", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["list_company_members", {}],
      ["list_my_companies", {}],
      ["get_company_settings", {}],
    ];
    for (const [name, args] of calls) {
      const result = (await rpc("tools/call", { name, arguments: args }, name)).result;
      expect(result.isError, name).not.toBe(true);
      expect(result.structuredContent).toBeTypeOf("object");
      expect(result.content[0].type).toBe("text");
      expect(result.content[0].text.length).toBeGreaterThan(0);
    }
  });

  // The model picks a screen by picking a tool, so each screen has exactly
  // one tool, and that tool's description names the screen and says which
  // tool fits when the user wants something else.
  it("shows each screen from exactly one tool, whose description sends other intents elsewhere", async () => {
    const message = await rpc("tools/list");
    const screens: Record<string, string> = {};
    for (const t of message.result.tools as any[]) { // any: tools/list from the wire
      const uri = t._meta?.ui?.resourceUri;
      if (uri) screens[t.name] = uri;
    }
    expect(screens).toEqual({
      list_stock_levels: "ui://stockroom/stock-table.html",
      open_reorder_form: "ui://stockroom/reorder-form.html",
      get_purchase_order: "ui://stockroom/purchase-order-card.html",
      show_inventory_dashboard: "ui://stockroom/inventory-dashboard.html",
    });
    const description = (name: string) => (message.result.tools as any[]).find((t) => t.name === name).description as string;
    const names: Record<string, RegExp> = {
      list_stock_levels: /STOCK TABLE/,
      open_reorder_form: /REORDER FORM/,
      get_purchase_order: /PURCHASE-ORDER CARD/,
      show_inventory_dashboard: /INVENTORY DASHBOARD/,
    };
    for (const [tool, screen] of Object.entries(names)) {
      expect(description(tool), tool).toMatch(screen);
      // Each names at least two of the other screen tools as the way to go instead.
      const others = Object.keys(names).filter((other) => other !== tool && description(tool).includes(other));
      expect(others.length, tool).toBeGreaterThanOrEqual(2);
    }
    // VERIFICATION.md, M2: "order more ice packs" made an order with a
    // quantity the model chose. create_purchase_order sends that to the form.
    expect(description("create_purchase_order")).toMatch(/open_reorder_form/);
    expect(description("create_purchase_order")).toMatch(/Never choose a quantity yourself/);
  });

  it("offers only widget pages as resources, and no prompts", async () => {
    // Resources are only the four MCP Apps widgets (ui://).
    const listed = (await rpc("resources/list")).result.resources as { uri: string }[];
    expect(listed.map((r) => r.uri).sort()).toEqual([
      "ui://stockroom/inventory-dashboard.html",
      "ui://stockroom/purchase-order-card.html",
      "ui://stockroom/reorder-form.html",
      "ui://stockroom/stock-table.html",
    ]);
    // No prompt capability is declared, so the server answers "method not
    // found" (JSON-RPC -32601, sent with HTTP 404, which rpc() reports as an error).
    await expect(rpc("prompts/list")).rejects.toThrow(/HTTP 404.*-32601/);
  });
});
