import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { getAuth } from "../../src/auth/auth";
import { MCP_URL, signInAndGetToken, signUpAndGetToken, type TestUser } from "../auth-helpers";
import { needsConfirmation } from "../mcp-call";
import { withOwnerDb } from "../owner-db";
import { SAMPLE_DATA, type SampleSet } from "../../db/sample-data";
import { seedCompany } from "../../db/seed";
import { testEmbedAll, TEST_MODEL } from "../../src/ai/test-embedder";

// The cross-tenant suite (book lesson 19.12; AGENTS.md "Proof"). Two
// companies, both on the shared tier (Stockroom Inventory has no enterprise
// database): shared tables in one database, kept apart by row-level security
// alone.
//
// Each test file acts as A and tries to reach B (and the other way round).
// Each company has a manager (who created it, Better Auth's admin) and a
// staff member (Better Auth's member), each connected for it.
//
// Each company gets its own settings, saved as the owner: A in JPY, B in CHF
// (codes no tool text mentions),
// with different day counts, so a leak of B's settings to A would show.
// Each company also gets its own sample set (db/sample-data.ts): A is Harbor
// Café Supply, B is Northgate Facilities, with different SKUs, suppliers and
// return rules, embedded with the test embedder. A SKU, supplier or rule of
// B's in A's answer is a leak.

export type Company = {
  manager: TestUser; // the company's manager, connected for it
  staff: TestUser; // a staff member, connected for it
  label: "A" | "B";
  sample: SampleSet;
  settings: { currency: string; default_lead_time_days: number; po_reminder_days: number };
};

export type Pair = { a: Company; b: Company };

const SETTINGS = {
  A: { currency: "JPY", default_lead_time_days: 11, po_reminder_days: 2 },
  B: { currency: "CHF", default_lead_time_days: 23, po_reminder_days: 5 },
} as const;

// Saves a company's settings as the owner (as an operator would), with the
// company set for the transaction like every write, so row-level security
// would refuse a row in another company's name even for a role without
// BYPASSRLS.
async function seedSettings(orgId: string, managerId: string, label: "A" | "B"): Promise<void> {
  const s = SETTINGS[label];
  await withOwnerDb(async (db) => {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query(
      `insert into company_settings (org_id, currency, default_lead_time_days, po_reminder_days, updated_by)
       values ($1, $2, $3, $4, $5)`,
      [orgId, s.currency, s.default_lead_time_days, s.po_reminder_days, managerId],
    );
    await db.query("commit");
  });
}

// Adds a new user to a company as staff, through Better Auth's adapter (as
// accepting an invitation would), and connects them for that company. They
// also have their own personal company, so they meet the picker.
export async function addMember(name: string, company: TestUser): Promise<TestUser> {
  const user = await signUpAndGetToken(name);
  const db = (await getAuth().$context).adapter;
  await db.create({ model: "member", data: { organizationId: company.orgId, userId: user.userId, role: "member", createdAt: new Date() } });
  return signInAndGetToken(user, company.orgId);
}

export async function twoCompanies(): Promise<Pair> {
  const aManager = await signUpAndGetToken("Ana A-Manager");
  const bManager = await signUpAndGetToken("Bilal B-Manager");
  await seedSettings(aManager.orgId, aManager.userId, "A");
  await seedSettings(bManager.orgId, bManager.userId, "B");

  await seedInventory(aManager.orgId, "company-a");
  await seedInventory(bManager.orgId, "company-b");

  const aStaff = await addMember("Amir A-Staff", aManager);
  const bStaff = await addMember("Bea B-Staff", bManager);

  return {
    a: { manager: aManager, staff: aStaff, label: "A", sample: "company-a", settings: SETTINGS.A },
    b: { manager: bManager, staff: bStaff, label: "B", sample: "company-b", settings: SETTINGS.B },
  };
}

// The test embedder, as the Worker uses in tests (EMBEDDINGS = "test").
export const TEST_EMBEDDER = { model: TEST_MODEL, embed: async (texts: string[]) => testEmbedAll(texts) };

// Gives a company a sample set, as the owner, with its tenant set (db/seed.ts).
export async function seedInventory(orgId: string, set: SampleSet): Promise<void> {
  const report = await withOwnerDb((db) => seedCompany(db, orgId, set, TEST_EMBEDDER));
  if (!report.seeded) throw new Error(`${orgId} already had inventory`);
}

// Words that appear only in one sample set's rules, to spot them elsewhere.
const RULE_TRACE: Record<SampleSet, string> = { "company-a": "cold chain", "company-b": "restocking fee" };

// Everything that would show that one of the victim's people, settings, ids,
// products, suppliers or rules reached the caller.
export function tracesOf(victim: Company): string[] {
  return [
    victim.manager.orgId,
    victim.manager.email,
    victim.staff.email,
    victim.manager.userId,
    victim.staff.userId,
    victim.label === "A" ? "Ana A-Manager" : "Bilal B-Manager",
    victim.label === "A" ? "Amir A-Staff" : "Bea B-Staff",
    victim.settings.currency,
    ...SAMPLE_DATA[victim.sample].products.map((p) => p.sku),
    ...SAMPLE_DATA[victim.sample].suppliers.map((s) => s.name),
    RULE_TRACE[victim.sample],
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

// A company's settings row, as the owner (bypasses row-level security), to
// prove an attempt changed nothing.
export const settingsRow = (company: Company) =>
  withOwnerDb(async (db) =>
    (
      await db.query<{ currency: string; default_lead_time_days: number; po_reminder_days: number }>(
        "select currency, default_lead_time_days, po_reminder_days from company_settings where org_id = $1",
        [company.manager.orgId],
      )
    ).rows[0],
  );

// ---- the owner's view, to prove an attempt changed nothing -------------------

// A company's inventory as the owner sees it (bypasses row-level security):
// products and stock, suppliers, orders and rules, in a stable order.
export const inventoryOf = (company: Company) =>
  withOwnerDb(async (db) => {
    const orgId = company.manager.orgId;
    const q = async (sql: string) => (await db.query(sql, [orgId])).rows;
    return {
      stock: await q("select p.sku, p.name, p.unit_cost_cents, p.supplier_id, p.active, s.on_hand from products p join stock_levels s using (org_id, product_id) where p.org_id = $1 order by p.sku"),
      movements: await q("select count(*)::int as n from stock_movements where org_id = $1"),
      suppliers: await q("select supplier_id, name, contact_email, lead_time_days, note from suppliers where org_id = $1 order by supplier_id"),
      orders: await q("select po_number, status, supplier_id, decided_by, received_by from purchase_orders where org_id = $1 order by po_number"),
      lines: await q("select count(*)::int as n from purchase_order_lines where org_id = $1"),
      rules: await q("select d.document_id, d.version, p.first_line, p.content from rule_documents d join rule_passages p using (org_id, document_id) where d.org_id = $1 order by d.document_id, p.first_line"),
    };
  });

// One of a company's ids, as the owner: what an attacker who guessed or
// learned it would send.
export const supplierIdOf = (company: Company) =>
  withOwnerDb(async (db) => (await db.query<{ id: number }>("select min(supplier_id)::int as id from suppliers where org_id = $1", [company.manager.orgId])).rows[0]!.id);
