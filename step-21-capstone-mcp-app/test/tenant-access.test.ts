import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { MCP_URL, removeFromCompany, setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";

// Negative tests for the tenant context, through the real /mcp endpoint.
// Membership decides which company's data a call may touch; the role decides
// what the call may do there. Each test tries to get past one of those and
// must fail.

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "tenant-access-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// One JSON-RPC request as `user`. Returns the HTTP status and the message
// (null when the server refused before the MCP layer, as with a 403).
async function rpc(user: TestUser, method: string, params: Record<string, unknown>, name?: string): Promise<{ status: number; message: any }> { // any: raw JSON-RPC from the wire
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
  return { status: response.status, message: data ? JSON.parse(data) : null };
}

async function callTool(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result
  const { status, message } = await rpc(user, "tools/call", { name, arguments: args }, name);
  expect(status).toBe(200);
  return message.result;
}

describe("a removed member's token", () => {
  it("is refused with 403 on the next call, for tools/list and for a tool", async () => {
    const user = await signUpAndGetToken("Rita Removed");
    // Works while they are a member...
    expect((await callTool(user, "get_company_settings", {})).isError).not.toBe(true);

    await removeFromCompany(user);

    // ...and the same, still unexpired token stops working at once.
    const list = await rpc(user, "tools/list", {});
    expect(list.status).toBe(403);
    expect(list.message.error.message).toMatch(/no longer a member/);

    const call = await rpc(user, "tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings");
    expect(call.status).toBe(403);
    expect(call.message.result).toBeUndefined();
  });
});

describe("a demoted manager", () => {
  it("loses the manager tool on the next call, with the same token", async () => {
    const user = await signUpAndGetToken("Dan Demoted");
    const before = await callTool(user, "list_company_members", {});
    expect(before.isError).not.toBe(true);
    expect(before.structuredContent.members).toHaveLength(1);

    await setRole(user, "member");

    const after = await callTool(user, "list_company_members", {});
    expect(after.isError).toBe(true);
    expect(after.content[0].text).toMatch(/^403 Forbidden: only managers/);
    expect(after.structuredContent).toBeUndefined();
  });

  it("can still use the staff tools on their own company's data", async () => {
    const user = await signUpAndGetToken("Mia Member");
    await setRole(user, "member");
    const result = await callTool(user, "get_company_settings", {});
    expect(result.isError).not.toBe(true);
  });
});

describe("a tool argument that names another company", () => {
  // Bob's company has settings; Alice's has none. Alice tries to reach Bob's
  // by putting his company and user into the tool arguments.
  let alice: TestUser;
  let bob: TestUser;
  let otherCompany: Record<string, string>;

  beforeAll(async () => {
    alice = await signUpAndGetToken("Alice");
    bob = await signUpAndGetToken("Bob");
    await withOwnerDb(async (db) => {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [bob.orgId]);
      await db.query("insert into company_settings (org_id, currency, updated_by) values ($1, 'CHF', $2)", [bob.orgId, bob.userId]);
      await db.query("commit");
    });
    otherCompany = {
      org_id: bob.orgId,
      orgId: bob.orgId,
      organization_id: bob.orgId,
      company_id: bob.orgId,
      tenant_id: bob.orgId,
      user_id: bob.userId,
      userId: bob.userId,
    };
  });

  it("is ignored: get_company_settings still reads only the caller's company", async () => {
    // The control: Bob's own call sees his settings.
    const bobs = await callTool(bob, "get_company_settings", {});
    expect(bobs.structuredContent.settings.currency).toBe("CHF");

    const result = await callTool(alice, "get_company_settings", otherCompany);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ configured: false, settings: null });
  });

  it("is ignored: list_company_members lists only the caller's company", async () => {
    const result = await callTool(alice, "list_company_members", otherCompany);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.members.map((m: any) => m.email)).toEqual([alice.email]); // any: tool result
  });
});

describe("no tool accepts a company or user as input", () => {
  it("has no input property that names an org, company, tenant, user or member", async () => {
    const user = await signUpAndGetToken("Tom Tools");
    const { message } = await rpc(user, "tools/list", {});
    const tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] = message.result.tools;
    expect(tools.length).toBeGreaterThan(0);

    const offenders = tools.flatMap((tool) =>
      Object.keys(tool.inputSchema.properties ?? {})
        .filter((property) => /org|organi[sz]ation|company|tenant|user|member/i.test(property))
        .map((property) => `${tool.name}.${property}`),
    );
    expect(offenders).toEqual([]);
  });
});
