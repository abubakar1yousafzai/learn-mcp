import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withDb } from "../../src/db/client";
import { withTenant } from "../../src/db/tenant";
import { withEnterpriseOwnerDb, withOwnerDb } from "../owner-db";
import { type Company, expectNoTraceOf, type Pair, rpc, tool, twoCompanies } from "./fixtures";

// Queries with the company filter taken away. Every tool's SQL says
// "where org_id = $1"; these tests remove that and check row-level security
// alone still keeps the other company out, as the Worker's own role
// (stockroom_app, through Hyperdrive).
//
// A and B are in different databases, so to put a victim's rows within reach
// the tests also break the router on purpose: they send A to B's database
// (and B to the shared one). Two mistakes at once, a wrong database and no
// WHERE clause, and still nothing leaks.

const TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings"] as const;

let pair: Pair;
beforeAll(async () => {
  pair = await twoCompanies();
  await tool(pair.a.admin, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 });
  await tool(pair.b.admin, "update_company_settings", { currency: "EUR", fiscal_year_start_month: 4, sales_threshold: 2000 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Each company's own database: where its rows are, and where the other
// company is sent when the router is "broken".
const homeOf = (c: Company) => (c.label === "A" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE_1") as "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE_1";
const ownerOf = (c: Company) => (c.label === "A" ? withOwnerDb : withEnterpriseOwnerDb);

const directions = [
  ["A (shared) in B's dedicated database", "a", "b"],
  ["B (dedicated) in the shared database", "b", "a"],
] as const;

describe.each(directions)("%s, with no WHERE clause", (_name, attackerKey, victimKey) => {
  it.each(TABLES)("%s: select * finds none of the victim's rows", async (table) => {
    const attacker = pair[attackerKey];
    const victim = pair[victimKey];
    // The victim really has rows here (seen as the owner, who bypasses RLS).
    const theirs = await ownerOf(victim)(async (db) =>
      (await db.query<{ n: number }>(`select count(*)::int as n from ${table} where org_id = $1`, [victim.admin.orgId])).rows[0]!.n,
    );
    expect(theirs).toBeGreaterThan(0);

    // The attacker's tenant set, in the victim's database, no WHERE at all.
    const rows = await withTenant(attacker.admin.orgId, async (db) => (await db.query(`select * from ${table}`)).rows, homeOf(victim));
    expect(rows.filter((r) => r.org_id !== attacker.admin.orgId)).toEqual([]);
  });
});

describe("the Worker's role can't switch row-level security off", () => {
  it.each([
    ["set row_security off", "set local row_security = off"],
    ["become the owner", "set local role neondb_owner"],
    ["drop the policy", "drop policy tenant_isolation on orders"],
    ["disable RLS on the table", "alter table orders disable row level security"],
  ])("refuses to %s", async (_what, sql) => {
    await expect(
      withTenant(pair.a.admin.orgId, async (db) => {
        await db.query(sql);
        return db.query("select * from orders");
      }, homeOf(pair.b)),
    ).rejects.toThrow();
  });

  it("with no company set at all, sees nothing in either database", async () => {
    for (const database of ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE_1"] as const) {
      const rows = await withDb(database, async (db) => (await db.query("select count(*)::int as n from orders")).rows);
      expect(rows, database).toEqual([{ n: 0 }]);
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

// Sends a company to the other company's database, as a broken router would.
async function misroute(company: Company, to: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE_1"): Promise<void> {
  await withOwnerDb((db) =>
    to === "HYPERDRIVE"
      ? db.query("delete from tenants where org_id = $1", [company.admin.orgId])
      : db.query(
          `insert into tenants (org_id, tier, database_binding) values ($1, 'enterprise', $2)
           on conflict (org_id) do update set tier = 'enterprise', database_binding = $2`,
          [company.admin.orgId, to],
        ),
  );
}

async function restore(company: Company): Promise<void> {
  await misroute(company, homeOf(company));
}

describe.each(directions)("every read tool, %s, with its WHERE clauses removed", (_name, attackerKey, victimKey) => {
  it("shows nothing of the victim's", async () => {
    const attacker = pair[attackerKey];
    const victim = pair[victimKey];
    const { message } = await rpc(attacker.admin.token, "tools/list");
    const tools: { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: any }[] = message.result.tools; // any: JSON Schema

    await misroute(attacker, homeOf(victim));
    stripped.length = 0;
    stripCompanyFilters();
    try {
      for (const t of tools.filter((t) => t.annotations?.readOnlyHint)) {
        const questions: (string | undefined)[] = t.inputSchema.properties?.question?.enum ?? [undefined];
        for (const question of questions) {
          const args: Record<string, unknown> = { ...(question && { question }), ...(t.name === "get_sales_summary" && { group_by: "customer" }) };
          if (t.name === "list_orders") args.customer_id = victim.only.customer_id;
          // The search tools take free text, not an enum: ask what the
          // victim's marker passage and product answer, so a leak would show.
          if (t.name === "search_sales_policy") args.question = "How big a discount can a salesperson give?";
          if (t.name === "find_products") args.looking_for = "an insulated cold box for vaccines";
          const { status, message: answer } = await rpc(attacker.admin.token, "tools/call", { name: t.name, arguments: args }, t.name);
          expect(status, t.name).toBe(200);
          expectNoTraceOf(victim, answer, `${t.name} ${question ?? ""} without WHERE`);
        }
      }
    } finally {
      vi.restoreAllMocks();
      await restore(attacker);
    }
    // The filters really were removed, from the tools' own queries.
    expect(stripped.some((sql) => /from orders o/.test(sql))).toBe(true);
    expect(stripped.length).toBeGreaterThan(5);
    // ...including the search tools' queries, so they were really asked.
    expect(stripped.some((sql) => /from policy_passages/.test(sql))).toBe(true);
    expect(stripped.some((sql) => /description_embedding <=>/.test(sql))).toBe(true);
    // One call per read tool and question, each a round trip to Neon: slow
    // on a small CI runner, so this test gets more than the 60 s default.
  }, 300_000);
});
