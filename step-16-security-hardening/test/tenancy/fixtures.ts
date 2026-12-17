import { exports } from "cloudflare:workers";
import type { Client } from "pg";
import { expect } from "vitest";
import { seedCompany } from "../../db/seed";
import { TEST_MODEL, testEmbed } from "../../src/ai/test-embedder";
import { toPgVector } from "../../src/ai/vectors";
import { getAuth } from "../../src/auth/auth";
import { MCP_URL, signInAndGetToken, signUpAndGetToken, type TestUser } from "../auth-helpers";
import { needsConfirmation } from "../mcp-call";
import { withEnterpriseOwnerDb, withOwnerDb } from "../owner-db";

// The cross-tenant suite (book lesson 19.12; AGENTS.md "Proof"). Two
// companies, on the two tiers:
//
//   A  shared tier: shared tables in the shared database, row-level security
//   B  enterprise tier: its own Neon database (HYPERDRIVE_ENTERPRISE_1)
//
// Each test file acts as A (and, where the tier matters, as B) and tries to
// reach the other company. Both companies get the same sample data, so ids
// like customer 3 exist in both; on top of that each gets rows only it has,
// named "<X>-Only", with ids far above the sample's, so a guessed id is
// one the other company really has and the caller really hasn't.

export type Company = {
  admin: TestUser; // the company's admin, connected for it
  member: TestUser; // a plain member, connected for it
  label: "A" | "B";
  only: { customer_id: number; product_id: number; order_id: number; order_no: string };
  marker: string; // appears in every row only this company has
};

export type Pair = { a: Company; b: Company };

// Ids for each company's own rows: far above the sample (1 to a few hundred)
// and different per company and per run, so they never collide.
let nextId = 900_000 + Math.floor(Math.random() * 50_000) * 10;

// Each company's sales policy: [line, rule]. Same topics, different limits
// (A allows 15%, B 10%), and every rule carries its company's marker.
export const POLICY_RULES = {
  A: [
    [4, "Sales staff may give a discount of up to 15% off the list price without approval. A-Only rule."],
    [5, "Customers may return unopened items within 30 days of delivery for a full refund. A-Only rule."],
    [6, "An approved customer gets net 30 terms: each invoice is due 30 days after the invoice date. A-Only rule."],
  ],
  B: [
    [4, "Sales staff may give a discount of up to 10% off the list price without approval. B-Only rule."],
    [5, "Customers may return unopened items within 14 days of delivery, minus a restocking fee. B-Only rule."],
    [6, "An approved customer gets net 15 terms: each invoice is due 15 days after the invoice date. B-Only rule."],
  ],
} as const satisfies Record<"A" | "B", readonly (readonly [number, string])[]>;

async function addOnlyRows(db: Client, orgId: string, label: string): Promise<Company["only"]> {
  const id = (nextId += 10);
  const marker = `${label}-Only`;
  // Order numbers are SO-<digits>: A's start SO-1, B's SO-2, so they never meet.
  const orderNo = `SO-${label === "A" ? 1 : 2}${id}`;
  await db.query("begin");
  await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  await db.query("insert into categories (org_id, category_id, name) values ($1, $2, $3)", [orgId, id, `${marker} Category`]);
  await db.query("insert into products (org_id, product_id, category_id, name, list_price) values ($1, $2, $2, $3, 777)", [
    orgId,
    id,
    `${marker} Widget`,
  ]);
  await db.query("insert into customers (org_id, customer_id, name, email, city) values ($1, $2, $3, $4, $5)", [
    orgId,
    id,
    `${marker} Traders`,
    `${label.toLowerCase()}-only-${id}@example.com`,
    `${marker} City`,
  ]);
  // The newest order of all, so a leak would also show first in list_orders.
  await db.query("insert into orders (org_id, order_id, order_no, customer_id, order_date) values ($1, $2, $3, $2, date '2026-11-29')", [
    orgId,
    id,
    orderNo,
  ]);
  await db.query("insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $2, 3, 777)", [orgId, id]);
  // Something for search by meaning to find, embedded with the test
  // embedder (the tests' EMBEDDINGS): the company's own product description
  // and its own sales policy, every passage carrying the marker. The two
  // companies' rules say the same kind of thing with different numbers, so
  // a leak would be a close match, not an unrelated one.
  const description = `${marker} insulated cold box that keeps vaccines and chilled food cold.`;
  await db.query("update products set description = $3, description_embedding = $4::vector, description_model = $5 where org_id = $1 and product_id = $2", [
    orgId,
    id,
    description,
    toPgVector(testEmbed(description)),
    TEST_MODEL,
  ]);
  await db.query(
    "insert into policy_documents (org_id, document_id, title, file, updated_by) values ($1, 'sales-policy', $2, 'sales-policy.md', 'test')",
    [orgId, `${marker} Sales policy`],
  );
  for (const [line, content] of POLICY_RULES[label === "A" ? "A" : "B"]) {
    await db.query(
      "insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, 'sales-policy', $2, $3, $4::vector, $5)",
      [orgId, line, content, toPgVector(testEmbed(content)), TEST_MODEL],
    );
  }
  await db.query("commit");
  return { customer_id: id, product_id: id, order_id: id, order_no: orderNo };
}

// Adds a new user to a company as a member, through Better Auth's adapter
// (as accepting an invitation would), and connects them for that company.
// They also have their own personal company, so they meet the picker.
export async function addMember(name: string, company: TestUser): Promise<TestUser> {
  const user = await signUpAndGetToken(name);
  const db = (await getAuth().$context).adapter;
  await db.create({ model: "member", data: { organizationId: company.orgId, userId: user.userId, role: "member", createdAt: new Date() } });
  return signInAndGetToken(user, company.orgId);
}

export async function twoCompanies(): Promise<Pair> {
  const aAdmin = await signUpAndGetToken("Ana A-Admin");
  const bAdmin = await signUpAndGetToken("Bilal B-Admin");

  // B on the enterprise tier first, then each seeded into its own database,
  // as an operator would (db:tenant, then db:seed).
  await withOwnerDb((db) =>
    db.query("insert into tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_1')", [bAdmin.orgId]),
  );
  const aOnly = await withOwnerDb(async (db) => {
    await seedCompany(db, aAdmin.orgId);
    return addOnlyRows(db, aAdmin.orgId, "A");
  });
  const bOnly = await withEnterpriseOwnerDb(async (db) => {
    await seedCompany(db, bAdmin.orgId);
    return addOnlyRows(db, bAdmin.orgId, "B");
  });

  const aMember = await addMember("Amir A-Member", aAdmin);
  const bMember = await addMember("Bea B-Member", bAdmin);

  return {
    a: { admin: aAdmin, member: aMember, label: "A", only: aOnly, marker: "A-Only" },
    b: { admin: bAdmin, member: bMember, label: "B", only: bOnly, marker: "B-Only" },
  };
}

// Everything that would show that one of the victim's rows, people or
// settings reached the caller.
export function tracesOf(victim: Company): string[] {
  return [
    victim.marker,
    victim.only.order_no,
    victim.admin.orgId,
    victim.admin.email,
    victim.member.email,
    victim.admin.userId,
    victim.member.userId,
    victim.label === "A" ? "Ana A-Admin" : "Bilal B-Admin",
  ];
}

export function expectNoTraceOf(victim: Company, result: unknown, what: string): void {
  const text = JSON.stringify(result ?? null);
  for (const trace of tracesOf(victim)) expect(text, `${what} shows ${trace}`).not.toContain(trace);
}

// ---- /mcp as one user -------------------------------------------------------

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "tenancy-suite", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export type Rpc = { status: number; message: any }; // any: raw JSON-RPC from the wire

export async function rpc(token: string, method: string, params: Record<string, unknown> = {}, name?: string): Promise<Rpc> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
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

// Confirms like a user who says yes (needsConfirmation, test/mcp-call.ts).
export async function tool(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result
  const once = async (callArgs: Record<string, unknown>) => {
    const { status, message } = await rpc(user.token, "tools/call", { name, arguments: callArgs }, name);
    expect(status, `${name} answered ${status}: ${JSON.stringify(message)}`).toBe(200);
    return message.result;
  };
  const first = await once(args);
  return needsConfirmation(first) ? once({ ...args, confirmation_token: first.structuredContent.confirmation_token }) : first;
}

// Order counts in each company's own database, as the owner (bypasses
// row-level security), to prove an attempt changed nothing.
export const orderCount = (company: Company) =>
  (company.label === "A" ? withOwnerDb : withEnterpriseOwnerDb)(async (db) =>
    (await db.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [company.admin.orgId])).rows[0]!.n,
  );
