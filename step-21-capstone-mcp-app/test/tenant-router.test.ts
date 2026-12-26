import { exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenant } from "../src/db/tenant";
import { handler } from "../src/handler";
import { type Tenant, tenantSchema } from "../src/tenant/context";
import { MCP_URL, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";

// The tenant router, end to end. Stockroom Inventory has one database: every
// company is on the shared tier (HYPERDRIVE), and the enterprise tier was left
// out of the design (NOTES.md). The router stays, so a dedicated database can
// be added later without touching a tool, and these tests prove it still
// fails closed: a tenants row naming a database this Worker doesn't have is
// refused, never quietly served from the shared one.

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "tenant-router-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function rpc(user: TestUser, method: string, params: Record<string, unknown>, name?: string): Promise<{ status: number; text: string; message: any }> { // any: raw JSON-RPC from the wire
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
  return { status: response.status, text, message: data ? JSON.parse(data) : null };
}

async function callTool(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result
  const { status, message } = await rpc(user, "tools/call", { name, arguments: args }, name);
  expect(status).toBe(200);
  return message.result;
}

// The tenant context the MCP server was handed for one request.
async function tenantSeenByServer(user: TestUser): Promise<Tenant> {
  const spy = vi.spyOn(handler, "fetch");
  const { status } = await rpc(user, "tools/list", {});
  expect(status).toBe(200);
  const options = spy.mock.calls.at(-1)?.[1];
  spy.mockRestore();
  return tenantSchema.parse(options?.authInfo?.extra?.tenant);
}

// Puts a company on a tier, as `npm run db:tenant` does (owner, shared database).
async function setTenantRow(orgId: string, tier: string, binding: string | null): Promise<void> {
  await withOwnerDb((db) =>
    db.query(
      `insert into tenants (org_id, tier, database_binding) values ($1, $2, $3)
       on conflict (org_id) do update set tier = excluded.tier, database_binding = excluded.database_binding`,
      [orgId, tier, binding],
    ),
  );
}

let sam: TestUser; // shared tier, no tenants row
let tess: TestUser; // shared tier, with a tenants row
beforeAll(async () => {
  sam = await signUpAndGetToken("Sam Shared");
  tess = await signUpAndGetToken("Tess Tenant-Row");
  await setTenantRow(tess.orgId, "shared", null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("which database a company gets", () => {
  it("a company with no tenants row is on the shared tier, in the shared database", async () => {
    expect(await tenantSeenByServer(sam)).toMatchObject({ orgId: sam.orgId, tier: "shared", database: "HYPERDRIVE" });
  });

  it("a shared row gives the same", async () => {
    expect(await tenantSeenByServer(tess)).toMatchObject({ orgId: tess.orgId, tier: "shared", database: "HYPERDRIVE" });
  });

  it("logs one line per call naming the company's tier and database, and no data", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await callTool(sam, "get_company_settings", {});
    const logged = lines.filter((l) => l.includes('"mcp_request"')).map((l) => JSON.parse(l));
    expect(logged).toEqual([
      expect.objectContaining({ orgId: sam.orgId, tier: "shared", database: "HYPERDRIVE", method: "tools/call", tool: "get_company_settings", status: 200 }),
    ]);
  });
});

describe("the router fails closed", () => {
  // HYPERDRIVE_ENTERPRISE_1 was a binding in step 20; it is not one here, so
  // a row left over from then is refused the same way.
  it.each(["HYPERDRIVE_NOPE", "HYPERDRIVE_ENTERPRISE_1"])("refuses a company whose row names %s, a database this server doesn't have, with 503", async (binding) => {
    const user = await signUpAndGetToken("Nia Nowhere");
    // Looks like a binding, so the table accepts it; the Worker's list doesn't have it.
    await setTenantRow(user.orgId, "enterprise", binding);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { status, text, message } = await rpc(user, "tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings");
    expect(status).toBe(503);
    expect(message.error.message).toMatch(/can't be reached just now/);
    // Not quietly served from the shared database, and nothing about why.
    expect(message.result).toBeUndefined();
    expect(text).not.toContain(binding);
  });

  it("answers 503 with Retry-After, and no internals, when the database is down from the start", async () => {
    vi.spyOn(Client.prototype, "connect").mockRejectedValue(new Error("connect ETIMEDOUT secret-host.neon.tech"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await exports.default.fetch(MCP_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${sam.token}`,
        host: "localhost:8787",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.text()).not.toContain("secret-host");
  });

  it("the tenants table refuses rows that don't make sense", async () => {
    const bad: [string, string | null][] = [
      ["enterprise", null], // enterprise needs a database
      ["shared", "HYPERDRIVE_ENTERPRISE_1"], // shared has none
      ["enterprise", "hyperdrive_lowercase"], // not a binding name
      ["gold", null], // not a tier
    ];
    for (const [tier, binding] of bad) {
      await expect(setTenantRow(`org-bad-${tier}`, tier, binding), `${tier} ${binding}`).rejects.toThrow(/violates check constraint/);
    }
  });
});

describe("the tenants table, as the Worker's role sees it", () => {
  it("shows a company only its own row", async () => {
    const asTess = await withTenant(tess.orgId, async (db) => (await db.query("select org_id, tier from tenants")).rows);
    expect(asTess).toEqual([{ org_id: tess.orgId, tier: "shared" }]);
    // Sam has no row, and can't see Tess's.
    const asSam = await withTenant(sam.orgId, async (db) => (await db.query("select org_id from tenants")).rows);
    expect(asSam).toEqual([]);
  });

  it("can't write it, so no tool can move a company between databases", async () => {
    await expect(
      withTenant(sam.orgId, (db) =>
        db.query("insert into tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_1')", [sam.orgId]),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(withTenant(tess.orgId, (db) => db.query("update tenants set tier = 'enterprise', database_binding = 'HYPERDRIVE_X'"))).rejects.toThrow(
      /permission denied/,
    );
  });
});
