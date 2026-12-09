import { exports } from "cloudflare:workers";
import { MCP_URL, type TestUser } from "./auth-helpers";

// Calls one tool through the real /mcp endpoint, as a signed-in test user,
// and returns the tool result (content, structuredContent, isError).

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "tool-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export async function callTool(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result from the wire
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }),
  });
  const text = await response.text();
  const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(data).result;
}
