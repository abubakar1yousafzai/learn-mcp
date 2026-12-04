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
    expect(Object.keys(tools).sort()).toEqual(["list_company_members"]);

    for (const tool of Object.values<any>(tools)) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeTruthy();
    }
    expect(tools.list_company_members.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("returns structured content and a short text summary", async () => {
    const message = await rpc("tools/call", { name: "list_company_members", arguments: {} }, "list_company_members");
    const result = message.result;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toBeTypeOf("object");
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text.length).toBeGreaterThan(0);
  });

  it("no longer offers the note resources or the summarize_notes prompt", async () => {
    // Neither capability is declared, so the server answers "method not found"
    // (JSON-RPC -32601, sent with HTTP 404, which rpc() reports as an error).
    await expect(rpc("resources/list")).rejects.toThrow(/HTTP 404.*-32601/);
    await expect(rpc("prompts/list")).rejects.toThrow(/HTTP 404.*-32601/);
  });
});
