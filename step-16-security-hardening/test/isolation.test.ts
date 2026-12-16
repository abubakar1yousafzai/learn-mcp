import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { MCP_URL, setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "isolation-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// Sends one JSON-RPC request to /mcp as `user` and returns the message.
async function rpc(user: TestUser, method: string, params: Record<string, unknown>, name?: string): Promise<any> { // any: raw JSON-RPC from the wire
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name && { "mcp-name": name }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  const text = await response.text();
  const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(data);
}

async function callTool(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result
  return (await rpc(user, "tools/call", { name, arguments: args }, name)).result;
}

// Two people in two different companies, each signed in through OAuth. Each
// sign-up makes its own company, with that person as its admin.
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  alice = await signUpAndGetToken("Alice");
  bob = await signUpAndGetToken("Bob");
});

describe("each company sees only its own people", () => {
  it("lists only Alice's company to Alice, and only Bob's to Bob", async () => {
    const forAlice = await callTool(alice, "list_company_members", {});
    const forBob = await callTool(bob, "list_company_members", {});
    expect(forAlice.structuredContent.members.map((m: { email: string }) => m.email)).toEqual([alice.email]);
    expect(forBob.structuredContent.members.map((m: { email: string }) => m.email)).toEqual([bob.email]);
  });
});

describe("list_company_members is for admins only", () => {
  it("lists the company for an admin", async () => {
    const admin = await signUpAndGetToken("Ada Admin");
    const result = await callTool(admin, "list_company_members", {});
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.members).toEqual([
      expect.objectContaining({ email: admin.email, role: "admin" }),
    ]);
  });

  it("returns a clear 403-style error to a member", async () => {
    const member = await signUpAndGetToken("Max Member");
    await setRole(member, "member");
    const result = await callTool(member, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins/);
    expect(result.structuredContent).toBeUndefined();
  });
});
