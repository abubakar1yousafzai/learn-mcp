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
    // The notes tools are gone: business data now lives in Neon.
    expect(Object.keys(tools).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);

    // The tools that write, and how. Every other tool only reads: safe to run
    // without asking.
    //   create_order             adds rows; twice means two orders
    //   invite_member            adds a pending invitation; again returns the same one
    //   update_company_settings  replaces the old values; the same values twice is the same
    //   update_company_playbook  replaces the old playbook; the same playbook twice is the same
    //   remove_member            takes access away; again changes nothing more
    //   add_policy_document      replaces a document's rules; again is the same
    //   add_to_draft             adds to the user's draft; twice adds twice
    //   clear_draft              deletes the user's draft; again there is nothing to delete
    //   submit_draft             saves the draft as an order; again returns the same order
    //   bulk_import_orders       queues new orders; the same file twice is two imports
    //   generate_sales_report    starts a new report run; twice is two reports
    //   approve_report           sends the approval; twice publishes once
    //   upgrade_plan             makes a new Stripe Checkout session each time
    //                            (openWorld: it calls Stripe); the plan itself
    //                            changes only through Stripe's webhook
    const writes: Record<string, object> = {
      bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      generate_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      update_company_settings: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      update_company_playbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Replaces the earlier version of a document; the same call twice is the same.
      add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      add_to_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      upgrade_plan: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    };
    for (const tool of Object.values<any>(tools)) {
      expect(tool.title).toBeTruthy();
      // The one tool without an output schema: generate_sales_report can
      // answer with a task handle (step 14), which is not a tool result, and
      // the SDK would refuse it against any output schema. Its finished
      // report has get_report_status's shape, inside the task's result.
      if (tool.name !== "generate_sales_report") expect(tool.outputSchema, tool.name).toBeTruthy();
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
      ["describe_schema", {}],
      ["answer_business_question", { question: "revenue_by_category" }],
      ["compare_designs", { question: "customer_count" }],
      ["list_orders", {}],
      ["get_sales_summary", { group_by: "month" }],
      ["show_dashboard", { title: "Everything", period: "last_quarter", panels: [{ type: "kpis" }, { type: "forecast" }, { type: "draft" }] }],
      ["open_order_form", {}],
      ["view_draft", {}],
      ["get_import_status", {}],
      ["get_report_status", {}],
      ["list_recent_events", {}],
      // This company has no policies loaded, so the search abstains: still a
      // result, not an error. (find_products, with no product embedded yet,
      // is a clear error instead; see test/tenancy/policy-search.test.ts.)
      ["search_sales_policy", { question: "Can I give a new customer 20% off?" }],
    ];
    for (const [name, args] of calls) {
      const result = (await rpc("tools/call", { name, arguments: args }, name)).result;
      expect(result.isError, name).not.toBe(true);
      expect(result.structuredContent).toBeTypeOf("object");
      expect(result.content[0].type).toBe("text");
      expect(result.content[0].text.length).toBeGreaterThan(0);
    }
  });

  it("offers only the widget pages and the skills as resources, and no prompts", async () => {
    // Since step 9 the resources are the MCP Apps widgets (ui://), and since
    // step 10 the skills' SKILL.md files (skill://); the note resources of
    // steps 2 to 4 are gone for good.
    const resources = (await rpc("resources/list")).result.resources;
    expect(resources.length).toBeGreaterThan(0);
    for (const resource of resources) expect(resource.uri).toMatch(/^(ui|skill):\/\/stockroom\//);
    // No prompt capability is declared, so the server answers "method not
    // found" (JSON-RPC -32601, sent with HTTP 404, which rpc() reports as an error).
    await expect(rpc("prompts/list")).rejects.toThrow(/HTTP 404.*-32601/);
  });
});
