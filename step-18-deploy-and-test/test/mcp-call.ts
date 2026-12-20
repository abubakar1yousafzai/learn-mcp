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

// Step 16: a tool that needs the user's confirmation answers its first call
// with a confirmation_token (this client declares no elicitation). callTool
// plays a user who says yes: it sends the token back once, with the same
// arguments. test/confirmations.test.ts checks each round on its own.
export function needsConfirmation(result: any): result is { structuredContent: { confirmation_token: string } } { // any: raw tool result
  return result?.isError === true && result.structuredContent?.confirmation_required === true;
}

export async function callTool(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result from the wire
  const first = await callOnce(user, name, args);
  if (!needsConfirmation(first)) return first;
  return callOnce(user, name, { ...args, confirmation_token: first.structuredContent.confirmation_token });
}

async function callOnce(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result from the wire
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

// The capabilities a client sends to say it supports the Tasks extension
// (step 14).
export const TASKS_CAPABILITIES = { extensions: { "io.modelcontextprotocol/tasks": {} } };

// The same for the Events extension (step 15).
export const EVENTS_CAPABILITIES = { extensions: { "io.modelcontextprotocol/events": {} } };

// Sends any MCP request through the real /mcp endpoint, with the client
// capabilities given, and returns the whole JSON-RPC answer, so a test can
// read either its result or its error. The Mcp-Name header carries what the
// spec says it must: the tool name for tools/call, the task id for tasks/*.
export async function mcpRequest(
  user: TestUser,
  method: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = {},
): Promise<{ result?: any; error?: { code: number; message: string; data?: unknown } }> { // any: raw result from the wire
  const name = typeof params.name === "string" ? params.name : typeof params.taskId === "string" ? params.taskId : undefined;
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name === undefined ? {} : { "mcp-name": name }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": capabilities } },
    }),
  });
  const text = await response.text();
  const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(data);
}

// The raw HTTP answer to one MCP request made with any bearer token (or none),
// for tests that check the status and WWW-Authenticate header themselves
// (401 for a bad token, 403 for a missing scope). The Mcp-Name header is the
// tool name, task id or resource URI, as the spec asks.
export function mcpHttp(token: string | null, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = {}): Promise<Response> {
  const name = [params.name, params.taskId, params.uri].find((v) => typeof v === "string") as string | undefined;
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name === undefined ? {} : { "mcp-name": name }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": capabilities } },
    }),
  });
}
