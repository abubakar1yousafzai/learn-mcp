import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withDb } from "../../src/db/client";
import { withTenant } from "../../src/db/tenant";
import { withOwnerDb } from "../owner-db";
import { expectNoTraceOf, type Pair, rpc, tool, twoCompanies } from "./fixtures";

// Queries with the company filter taken away. Every tool's SQL says
// "where org_id = $1"; these tests remove that and check row-level security
// alone still keeps the other company out, as the Worker's own role
// (stockroom_app, through Hyperdrive). Both companies are in the one shared
// database, so the victim's rows are always within reach of a query: only
// the policy stands between them.

// Every business table, and the stock_levels view (security_invoker, so the
// tables' policies apply through it). twoCompanies seeds both companies'
// inventory, so every one holds rows of both.
const TABLES = [
  "tenants",
  "company_settings",
  "audit_log",
  "suppliers",
  "products",
  "stock_movements",
  "stock_levels",
  "purchase_orders",
  "purchase_order_lines",
  "rule_documents",
  "rule_passages",
] as const;

// Arguments for the read tools that need some, so each really runs its
// queries with the filters removed.
const READ_ARGS: Record<string, Record<string, unknown>> = {
  find_products: { looking_for: "gloves to protect hands" },
  get_purchase_order: { po_number: 1 },
  search_return_rules: { question: "Can a damaged item be returned?" },
};

let pair: Pair;
beforeAll(async () => {
  pair = await twoCompanies();
  // An audit_log row for each company (every tool call writes one), and a
  // tenants row for each, so every table holds rows of both.
  await tool(pair.a.manager, "get_company_settings", {});
  await tool(pair.b.manager, "get_company_settings", {});
  await withOwnerDb(async (db) => {
    for (const company of [pair.a, pair.b]) {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [company.manager.orgId]);
      await db.query("insert into tenants (org_id, tier) values ($1, 'shared') on conflict (org_id) do nothing", [company.manager.orgId]);
      await db.query("commit");
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const directions = [
  ["A reading B's rows", "a", "b"],
  ["B reading A's rows", "b", "a"],
] as const;

describe.each(directions)("%s, with no WHERE clause", (_name, attackerKey, victimKey) => {
  it.each(TABLES)("%s: select * finds none of the victim's rows", async (table) => {
    const attacker = pair[attackerKey];
    const victim = pair[victimKey];
    // The victim really has rows here (seen as the owner, who bypasses RLS).
    const theirs = await withOwnerDb(async (db) =>
      (await db.query<{ n: number }>(`select count(*)::int as n from ${table} where org_id = $1`, [victim.manager.orgId])).rows[0]!.n,
    );
    expect(theirs).toBeGreaterThan(0);

    // The attacker's tenant set, no WHERE at all.
    const rows = await withTenant(attacker.manager.orgId, async (db) => (await db.query(`select * from ${table}`)).rows);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.org_id !== attacker.manager.orgId)).toEqual([]);
  });

  it("can't write a row in the victim's name", async () => {
    const attacker = pair[attackerKey];
    const victim = pair[victimKey];
    await expect(
      withTenant(attacker.manager.orgId, (db) =>
        db.query("update company_settings set currency = 'USD' where org_id = $1", [victim.manager.orgId]),
      ).then((r) => r.rowCount),
    ).resolves.toBe(0);
    await expect(
      withTenant(attacker.manager.orgId, (db) =>
        db.query(
          "insert into audit_log (org_id, user_id, client_id, tool, outcome, duration_ms, request_id) values ($1, 'x', 'x', 'get_company_settings', 'ok', 1, 'x')",
          [victim.manager.orgId],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

describe("the Worker's role can't switch row-level security off", () => {
  it.each([
    ["set row_security off", "set local row_security = off"],
    ["become the owner", "set local role neondb_owner"],
    ["drop the policy", "drop policy tenant_isolation on company_settings"],
    ["disable RLS on the table", "alter table company_settings disable row level security"],
    ["empty a table", "truncate company_settings"],
    ["change the audit log", "delete from audit_log"],
    ["rewrite stock history", "update stock_movements set quantity = 1000"],
    ["delete stock history", "delete from stock_movements"],
    ["delete a purchase order", "delete from purchase_orders"],
    ["delete a product", "delete from products"],
  ])("refuses to %s", async (_what, sql) => {
    await expect(
      withTenant(pair.a.manager.orgId, async (db) => {
        await db.query(sql);
        return db.query("select * from company_settings");
      }),
    ).rejects.toThrow();
  });

  it("with no company set at all, sees nothing", async () => {
    for (const table of TABLES) {
      const rows = await withDb("HYPERDRIVE", async (db) => (await db.query(`select count(*)::int as n from ${table}`)).rows);
      expect(rows, table).toEqual([{ n: 0 }]);
    }
  });
});

// Removes every company filter from the SQL a tool sends, keeping $1 in use
// so the query still parses: "o.org_id = $1" becomes "($1::text is not null)".
const COMPANY_FILTER = /\b(?:[a-z_]+\.)?org_id\s*=\s*\$1\b/g;
const stripped: string[] = [];

function stripCompanyFilters(): void {
  const realQuery = Client.prototype.query;
  vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, config: any, ...rest: any[]) { // any: pg's overloaded query()
    const text: unknown = typeof config === "string" ? config : config?.text;
    if (typeof text === "string" && COMPANY_FILTER.test(text)) {
      COMPANY_FILTER.lastIndex = 0;
      const without = text.replace(COMPANY_FILTER, "($1::text is not null)");
      stripped.push(without);
      config = typeof config === "string" ? without : { ...config, text: without };
    }
    COMPANY_FILTER.lastIndex = 0;
    return (realQuery as (...args: unknown[]) => unknown).call(this, config, ...rest);
  } as never);
}

describe.each(directions)("every read tool, %s, with its WHERE clauses removed", (_name, attackerKey, victimKey) => {
  it("shows nothing of the victim's", async () => {
    const attacker = pair[attackerKey];
    const victim = pair[victimKey];
    const { message } = await rpc(attacker.manager.token, "tools/list");
    const tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] = message.result.tools;

    stripped.length = 0;
    stripCompanyFilters();
    try {
      for (const t of tools.filter((t) => t.annotations?.readOnlyHint)) {
        const { status, message: answer } = await rpc(
          attacker.manager.token,
          "tools/call",
          { name: t.name, arguments: READ_ARGS[t.name] ?? {} },
          t.name,
        );
        expect(status, t.name).toBe(200);
        expect(answer.result?.isError, `${t.name}: ${JSON.stringify(answer)}`).not.toBe(true);
        expectNoTraceOf(victim, answer, `${t.name} without WHERE`);
      }
    } finally {
      vi.restoreAllMocks();
    }
    // The filters really were removed, from the tools' own queries.
    for (const table of ["company_settings", "products", "suppliers", "purchase_orders", "rule_passages"]) {
      expect(stripped.some((sql) => new RegExp(`from ${table}\\b`).test(sql)), table).toBe(true);
    }
  }, 120_000);
});
