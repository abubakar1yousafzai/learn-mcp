import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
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

const ORDERS_IN_SAMPLE = 130;

describe("a removed member's token", () => {
  it("is refused with 403 on the next call, for tools/list and for a tool", async () => {
    const user = await signUpAndGetToken("Rita Removed");
    // Works while they are a member...
    expect((await callTool(user, "describe_schema", { table: "orders" })).isError).not.toBe(true);

    await removeFromCompany(user);

    // ...and the same, still unexpired token stops working at once.
    const list = await rpc(user, "tools/list", {});
    expect(list.status).toBe(403);
    expect(list.message.error.message).toMatch(/no longer a member/);

    const call = await rpc(user, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(call.status).toBe(403);
    expect(call.message.result).toBeUndefined();
  });
});

describe("a demoted admin", () => {
  it("loses the admin tool on the next call, with the same token", async () => {
    const user = await signUpAndGetToken("Dan Demoted");
    const before = await callTool(user, "list_company_members", {});
    expect(before.isError).not.toBe(true);
    expect(before.structuredContent.members).toHaveLength(1);

    await setRole(user, "member");

    const after = await callTool(user, "list_company_members", {});
    expect(after.isError).toBe(true);
    expect(after.content[0].text).toMatch(/^403 Forbidden: only company admins/);
    expect(after.structuredContent).toBeUndefined();
  });

  it("can still use the member tools on their own company's data", async () => {
    const user = await signUpAndGetToken("Mia Member");
    await setRole(user, "member");
    const result = await callTool(user, "describe_schema", { table: "orders" });
    expect(result.isError).not.toBe(true);
  });
});

describe("a tool argument that names another company", () => {
  // Bob's company has the sample data; Alice's has none. Alice tries to reach
  // Bob's rows by putting his company and user into the tool arguments.
  let alice: TestUser;
  let bob: TestUser;
  let otherCompany: Record<string, string>;

  beforeAll(async () => {
    alice = await signUpAndGetToken("Alice");
    bob = await signUpAndGetToken("Bob");
    await withOwnerDb((db) => seedCompany(db, bob.orgId));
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

  it("is ignored: describe_schema still counts only the caller's company", async () => {
    // The control: Bob's own call sees his rows.
    const bobs = await callTool(bob, "describe_schema", { table: "orders" });
    expect(bobs.structuredContent.tables[0].rowsInYourCompany).toBe(ORDERS_IN_SAMPLE);

    const result = await callTool(alice, "describe_schema", { table: "orders", ...otherCompany });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.tables[0].rowsInYourCompany).toBe(0);
  });

  it("is ignored: list_orders returns none of the other company's orders", async () => {
    const result = await callTool(alice, "list_orders", { limit: 50, ...otherCompany });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.orders).toEqual([]);
    expect(result.structuredContent.next_cursor).toBeNull();
  });

  it("is ignored: answer_business_question has no rows from the other company", async () => {
    const result = await callTool(alice, "answer_business_question", { question: "best_customers", ...otherCompany });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.rows).toEqual([]);
  });

  it("is ignored: list_company_members lists only the caller's company", async () => {
    const result = await callTool(alice, "list_company_members", otherCompany);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.members.map((m: any) => m.email)).toEqual([alice.email]);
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
