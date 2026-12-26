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
    // Stockroom Inventory, instruction 3: the sales tools are gone and the
    // company and member tools stay. Instruction 4 adds the inventory tools.
    expect(Object.keys(tools).sort()).toEqual([
      "get_company_settings",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "remove_member",
      "update_company_settings",
    ]);

    // The tools that write, and how. Every other tool only reads: safe to run
    // without asking.
    //   invite_member            adds a pending invitation; again returns the same one
    //   update_company_settings  replaces the old values; the same values twice is the same
    //   remove_member            takes access away; again changes nothing more
    const writes: Record<string, object> = {
      invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      update_company_settings: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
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

  it("offers only widget pages as resources, and no prompts", async () => {
    // Resources are only the MCP Apps widgets (ui://). Until the first
    // widget is registered (instruction 5) there are none, and the server
    // then has no resources capability at all: "method not found".
    const listed = await rpc("resources/list").then(
      (message) => message.result.resources as { uri: string }[],
      (error: Error) => {
        expect(error.message).toMatch(/HTTP 404.*-32601/);
        return [];
      },
    );
    for (const resource of listed) expect(resource.uri).toMatch(/^ui:\/\/stockroom\//);
    // No prompt capability is declared, so the server answers "method not
    // found" (JSON-RPC -32601, sent with HTTP 404, which rpc() reports as an error).
    await expect(rpc("prompts/list")).rejects.toThrow(/HTTP 404.*-32601/);
  });
});
