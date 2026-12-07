import { exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { withTenant } from "../src/db/tenant";
import { handler } from "../src/handler";
import { type Tenant, tenantSchema } from "../src/tenant/context";
import { MCP_URL, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withEnterpriseOwnerDb, withOwnerDb } from "./owner-db";

// The tenant router, end to end. Two companies call the same tools: Sam is
// on the shared tier (no tenants row), Erin is on the enterprise tier (a
// tenants row naming HYPERDRIVE_ENTERPRISE_1). Each test then looks inside
// both databases, as the owner, to see where the rows really are.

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

// One of the two run databases, as the owner (sees every company's rows).
type Database = <T>(work: (db: Client) => Promise<T>) => Promise<T>;
const sharedDb: Database = withOwnerDb;
const enterpriseDb: Database = withEnterpriseOwnerDb;
const ordersOf = (where: Database, orgId: string) =>
  where(async (db) => (await db.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId])).rows[0]!.n);

const ORDERS_IN_SAMPLE = 130;

let sam: TestUser; // shared tier
let erin: TestUser; // enterprise tier
beforeAll(async () => {
  sam = await signUpAndGetToken("Sam Shared");
  erin = await signUpAndGetToken("Erin Enterprise");
  // Set the tier first, then seed into the company's own database, as an
  // operator would (db:tenant, then db:seed).
  await setTenantRow(erin.orgId, "enterprise", "HYPERDRIVE_ENTERPRISE_1");
  await withOwnerDb((db) => seedCompany(db, sam.orgId));
  await withEnterpriseOwnerDb((db) => seedCompany(db, erin.orgId));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("which database a company gets", () => {
  it("a company with no tenants row is on the shared tier, in the shared database", async () => {
    expect(await tenantSeenByServer(sam)).toMatchObject({ orgId: sam.orgId, tier: "shared", database: "HYPERDRIVE" });
  });

  it("an enterprise row sends the company to its own database", async () => {
    expect(await tenantSeenByServer(erin)).toMatchObject({
      orgId: erin.orgId,
      tier: "enterprise",
      database: "HYPERDRIVE_ENTERPRISE_1",
    });
  });

  it("reads the row on every request, so a change counts on the next call", async () => {
    const user = await signUpAndGetToken("Flo Flip");
    expect((await tenantSeenByServer(user)).tier).toBe("shared");
    await setTenantRow(user.orgId, "enterprise", "HYPERDRIVE_ENTERPRISE_1");
    expect((await tenantSeenByServer(user)).tier).toBe("enterprise");
    await setTenantRow(user.orgId, "shared", null);
    expect((await tenantSeenByServer(user)).tier).toBe("shared");
  });
});

describe("the same tools, each company's own database", () => {
  it("reads: each company sees its own 130 orders, from its own database", async () => {
    for (const user of [sam, erin]) {
      const result = await callTool(user, "describe_schema", { table: "orders" });
      expect(result.structuredContent.tables[0].rowsInYourCompany).toBe(ORDERS_IN_SAMPLE);
    }
    // And the rows are where the router says: none of Erin's in the shared
    // database, none of Sam's in the enterprise one.
    expect(await ordersOf(sharedDb, erin.orgId)).toBe(0);
    expect(await ordersOf(enterpriseDb, erin.orgId)).toBe(ORDERS_IN_SAMPLE);
    expect(await ordersOf(enterpriseDb, sam.orgId)).toBe(0);
  });

  it("logs one line per call naming the company's tier and database, and no data", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    for (const user of [sam, erin]) await callTool(user, "list_orders", { limit: 1 });
    const logged = lines.filter((l) => l.includes('"mcp_request"')).map((l) => JSON.parse(l));
    expect(logged).toEqual([
      expect.objectContaining({ orgId: sam.orgId, tier: "shared", database: "HYPERDRIVE", method: "tools/call", tool: "list_orders", status: 200 }),
      expect.objectContaining({ orgId: erin.orgId, tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE_1", tool: "list_orders", status: 200 }),
    ]);
    // Ids only: no order, customer or argument.
    expect(lines.join("\n")).not.toMatch(/SO-\d|limit/);
  });

  it("writes: create_order lands in the company's own database and nowhere else", async () => {
    for (const [user, home, other] of [
      [sam, sharedDb, enterpriseDb],
      [erin, enterpriseDb, sharedDb],
    ] as const) {
      const { customer, product } = await home(async (db) => {
        const c = await db.query<{ id: number }>("select customer_id as id from customers where org_id = $1 order by 1 limit 1", [user.orgId]);
        const p = await db.query<{ id: number }>("select product_id as id from products where org_id = $1 order by 1 limit 1", [user.orgId]);
        return { customer: c.rows[0]!.id, product: p.rows[0]!.id };
      });

      const before = await ordersOf(home, user.orgId);
      const result = await callTool(user, "create_order", { customer_id: customer, items: [{ product_id: product, quantity: 2 }] });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);

      expect(await ordersOf(home, user.orgId)).toBe(before + 1);
      expect(await ordersOf(other, user.orgId)).toBe(0);
    }
  }, 90_000); // two companies, two databases, about ten round trips each
});

describe("the router fails closed", () => {
  it("refuses a company whose row names a database this server doesn't have, with 503", async () => {
    const user = await signUpAndGetToken("Nia Nowhere");
    // Looks like a binding, so the table accepts it; the Worker's list doesn't have it.
    await setTenantRow(user.orgId, "enterprise", "HYPERDRIVE_NOPE");
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { status, text, message } = await rpc(user, "tools/call", { name: "describe_schema", arguments: {} }, "describe_schema");
    expect(status).toBe(503);
    expect(message.error.message).toMatch(/can't be reached just now/);
    // Not quietly served from the shared database, and nothing about why.
    expect(message.result).toBeUndefined();
    expect(text).not.toContain("HYPERDRIVE_NOPE");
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
    const asErin = await withTenant(erin.orgId, async (db) => (await db.query("select org_id, tier from tenants")).rows);
    expect(asErin).toEqual([{ org_id: erin.orgId, tier: "enterprise" }]);
    // Sam has no row, and can't see Erin's.
    const asSam = await withTenant(sam.orgId, async (db) => (await db.query("select org_id from tenants")).rows);
    expect(asSam).toEqual([]);
  });

  it("can't write it, so no tool can move a company between databases", async () => {
    await expect(
      withTenant(sam.orgId, (db) =>
        db.query("insert into tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_1')", [sam.orgId]),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(withTenant(erin.orgId, (db) => db.query("update tenants set tier = 'shared', database_binding = null"))).rejects.toThrow(
      /permission denied/,
    );
  });
});

describe("the same migrations everywhere", () => {
  it("the shared and the enterprise database have run exactly the same migrations", async () => {
    const names = (db: Client) => db.query<{ name: string }>("select name from schema_migrations order by name").then((r) => r.rows.map((row) => row.name));
    const shared = await withOwnerDb(names);
    const enterprise = await withEnterpriseOwnerDb(names);
    expect(shared).toEqual(inject("migrationNames"));
    expect(enterprise).toEqual(shared);
  });
});
