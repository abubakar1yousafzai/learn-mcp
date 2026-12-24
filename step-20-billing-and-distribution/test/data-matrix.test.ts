import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import { connection, withDb } from "../src/db/client";
import { withTenant } from "../src/db/tenant";
import { decodeCursor } from "../src/events/store";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// The data matrix (book lesson 19.12): act as one company, A, against every
// business table and every tool, and find nothing of company B's.
//
// Both companies get the sample data (so they share every id: customer 3
// exists in both), and B also gets rows only it has, all named "B-Only", in
// every table. Any of B's rows reaching A shows up as a B-Only name, a wrong
// count or a wrong total.
//
// Two layers, because they catch different bugs (see NOTES.md):
// 1. The matrix proper: the Worker as it runs in production, as
//    stockroom_app under row-level security.
// 2. The query check: the same tool calls with row-level security bypassed,
//    which must give exactly the same answers. Only a query that filters by
//    company on its own passes both.

const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;
const TOTAL_REVENUE = 98584.65;
const B_MARKERS = ["B-Only", "SO-90001", "b-only@example.com", "Bergen"];

let a: TestUser;
let b: TestUser;
let bOnly: { customer_id: number; product_id: number; order_id: number };
const expectedA: Record<string, number> = {};

beforeAll(async () => {
  a = await signUpAndGetToken("Ada Matrix");
  b = await signUpAndGetToken("Ben Matrix");
  await withOwnerDb(async (db) => {
    await seedCompany(db, a.orgId);
    await seedCompany(db, b.orgId);

    // Rows only B has, in every table. Written as the owner, with B set as
    // the company (the owner bypasses row-level security on Neon anyway).
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [b.orgId]);
    const category = (await db.query("insert into categories (org_id, name) values ($1, 'B-Only Category') returning category_id", [b.orgId])).rows[0];
    const product = (
      await db.query("insert into products (org_id, category_id, name, list_price) values ($1, $2, 'B-Only Widget', 999) returning product_id", [
        b.orgId,
        category.category_id,
      ])
    ).rows[0];
    const customer = (
      await db.query(
        "insert into customers (org_id, name, email, city) values ($1, 'B-Only Traders', 'b-only@example.com', 'Bergen') returning customer_id",
        [b.orgId],
      )
    ).rows[0];
    // B's newest order, after every sample order, so a leak would also move
    // "latest order" answers (lapsed customers, list_orders' first row).
    const order = (
      await db.query("insert into orders (org_id, order_no, customer_id, order_date) values ($1, 'SO-90001', $2, date '2026-11-28') returning order_id", [
        b.orgId,
        customer.customer_id,
      ])
    ).rows[0];
    await db.query("insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, 7, 999)", [
      b.orgId,
      order.order_id,
      product.product_id,
    ]);
    await db.query("commit");
    bOnly = { customer_id: customer.customer_id, product_id: product.product_id, order_id: order.order_id };

    for (const table of TABLES) {
      expectedA[table] = (await db.query(`select count(*)::int as n from ${table} where org_id = $1`, [a.orgId])).rows[0].n;
    }
  });
});

describe("matrix: every business table, as company A", () => {
  it.each(TABLES)("%s: A sees all of its rows and none of B's", async (table) => {
    const rows = await withTenant(a.orgId, async (db) =>
      (await db.query(`select org_id, count(*)::int as n from ${table} group by org_id`)).rows,
    );
    // No WHERE clause on purpose: only row-level security stands between
    // this query and B's rows.
    expect(rows).toEqual([{ org_id: a.orgId, n: expectedA[table] }]);
  });

  it.each(TABLES)("%s: with no company set, nothing at all", async (table) => {
    const rows = await withDb("HYPERDRIVE", async (db) => (await db.query(`select count(*)::int as n from ${table}`)).rows);
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("A can't write an order in B's name (WITH CHECK)", async () => {
    await expect(
      withTenant(a.orgId, (db) =>
        db.query("insert into orders (org_id, order_no, customer_id, order_date) values ($1, 'SO-66666', $2, date '2026-11-30')", [
          b.orgId,
          bOnly.customer_id,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("A can't add a line to B's order (WITH CHECK)", async () => {
    await expect(
      withTenant(a.orgId, (db) =>
        db.query("insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, 1, 1)", [
          b.orgId,
          bOnly.order_id,
          bOnly.product_id,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

// Every read tool, with arguments that touch every table. create_order is
// checked on its own below, because it writes.
const QUESTIONS = [
  "revenue_by_category", "average_order_value", "revenue_by_city", "repeat_customers", "biggest_orders",
  "unsold_products", "lapsed_customers",
];
const READ_CALLS: [string, Record<string, unknown>][] = [
  ["describe_schema", {}],
  ...QUESTIONS.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 25 }]),
  ...["customer_count", "customer_cities", "revenue_by_category", "units_by_product"].map(
    (question): [string, Record<string, unknown>] => ["compare_designs", { question }],
  ),
  ["get_sales_summary", { group_by: "month", limit: 36 }],
  ["get_sales_summary", { group_by: "product", limit: 36 }],
  ["get_sales_summary", { group_by: "customer", limit: 36 }],
  ["show_dashboard", { title: "All", period: "all_time", panels: ["month", "product", "customer", "category", "city"].map((group_by) => ({ type: "chart", group_by })) }],
  ["show_dashboard", { title: "All", period: "all_time", panels: [{ type: "kpis" }, ...["orders", "biggest_orders", "lapsed_customers", "repeat_customers", "unsold_products"].map((view) => ({ type: "table", view }))] }],
  ["show_dashboard", { title: "Mine", period: "last_12_months", panels: ["forecast", "draft", "imports", "reports"].map((type) => ({ type })) }],
  ["list_orders", { limit: 50 }],
  ["open_order_form", {}],
  ["get_import_status", {}],
  ["get_report_status", {}],
  ["list_recent_events", { limit: 50 }],
];

// list_recent_events' cursor also holds the time it was made (to flag one
// older than 30 days), so two calls a minute apart differ there. Compare
// only the event number it points at.
function withoutCursorTime(result: any): any { // any: raw tool result
  const cursor = result?.structuredContent?.cursor;
  if (typeof cursor !== "string" || !result.structuredContent.events) return result;
  const seq = decodeCursor(cursor)?.seq;
  return { ...result, structuredContent: { ...result.structuredContent, cursor: `seq:${seq}` } };
}

// Runs every read call, following list_orders' cursor to the end.
async function everyReadAnswer(): Promise<Record<string, unknown>> {
  const answers: Record<string, unknown> = {};
  for (const [name, args] of READ_CALLS) {
    let result = await callTool(a, name, args);
    answers[`${name} ${JSON.stringify(args)}`] = result;
    for (let page = 2; name === "list_orders" && result.structuredContent?.next_cursor; page++) {
      result = await callTool(a, name, { ...args, cursor: result.structuredContent.next_cursor });
      answers[`${name} page ${page}`] = result;
    }
  }
  return answers;
}

let underRls: Record<string, unknown>;

describe("matrix: every tool, as company A", () => {
  it("answers every call, with nothing of B's in it", async () => {
    underRls = await everyReadAnswer();
    for (const [call, result] of Object.entries(underRls)) {
      const json = JSON.stringify(result);
      expect((result as any).isError, `${call}: ${json.slice(0, 300)}`).not.toBe(true);
      for (const marker of B_MARKERS) expect(json, call).not.toContain(marker);
    }
  }, 180_000); // about 25 tool calls, each signed in and on its own connection

  it("counts and totals are exactly A's own", async () => {
    const answer = (key: string) => (underRls[key] as any).structuredContent;
    const schema = answer('describe_schema {}');
    for (const table of schema.tables) expect(table.rowsInYourCompany, table.name).toBe(expectedA[table.name]);
    for (const group_by of ["month", "product", "customer"]) {
      expect(answer(`get_sales_summary {"group_by":"${group_by}","limit":36}`).totals.revenue).toBe(TOTAL_REVENUE);
    }
    const orders = Object.entries(underRls)
      .filter(([key]) => key.startsWith("list_orders"))
      .flatMap(([, result]) => (result as any).structuredContent.orders);
    expect(orders).toHaveLength(expectedA.orders!);
  });

  it("create_order treats B's customer and product as not found, and saves nothing", async () => {
    const before = expectedA.orders;
    const missing = await callTool(a, "create_order", { customer_id: 2_000_000_000, items: [{ product_id: 1, quantity: 1 }] });
    const theirs = await callTool(a, "create_order", { customer_id: bOnly.customer_id, items: [{ product_id: 1, quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text.replace(String(bOnly.customer_id), "ID")).toBe(missing.content[0].text.replace("2000000000", "ID"));

    const customer = (await withTenant(a.orgId, (db) => db.query("select customer_id from customers limit 1"))).rows[0].customer_id;
    const product = await callTool(a, "create_order", { customer_id: customer, items: [{ product_id: bOnly.product_id, quantity: 1 }] });
    expect(product.isError).toBe(true);
    expect(product.content[0].text).toContain("not found in your company");

    const after = await withOwnerDb(async (db) => (await db.query("select count(*)::int as n from orders where org_id = $1", [a.orgId])).rows[0].n);
    expect(after).toBe(before);
  });
});

describe("query check: the same answers with row-level security bypassed", () => {
  afterEach(() => vi.restoreAllMocks());

  it("every query filters by company on its own", async () => {
    // The tools connect as the owner, which has BYPASSRLS on Neon: nothing
    // but the queries' own `org_id = $1` keeps B's rows out now.
    vi.spyOn(connection, "url").mockReturnValue(env.TEST_OWNER_DATABASE_URL);
    const role = await withDb("HYPERDRIVE", async (db) =>
      (await db.query("select current_user as name, rolbypassrls as bypass from pg_roles where rolname = current_user")).rows[0],
    );
    expect(role).toEqual({ name: "neondb_owner", bypass: true });
    // And it really does see past the policies, or this test proves nothing.
    const everyone = await withTenant(a.orgId, async (db) => (await db.query("select count(distinct org_id)::int as n from orders")).rows[0].n);
    expect(everyone).toBeGreaterThan(1);

    const bypassed = await everyReadAnswer();
    for (const [call, result] of Object.entries(underRls ?? {})) {
      expect(withoutCursorTime(bypassed[call]), call).toEqual(withoutCursorTime(result));
    }
    expect(Object.keys(bypassed)).toEqual(Object.keys(underRls));
  }, 180_000); // the same calls, straight to Neon without Hyperdrive
});

describe("what row-level security doesn't cover (lesson 19.10)", () => {
  // Objects that read with their owner's rights, and the owner has BYPASSRLS.
  const USER_SCHEMAS = "n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'";

  // One exception, on purpose (step 15, migration 0017): the outbox
  // sweeper's pending_event_orgs(), which takes no arguments and returns
  // company ids only, never a row. Any other function, or this one returning
  // more than ids, fails here.
  it("the connector can call no SECURITY DEFINER function but the sweeper's and the Stripe webhook's lookups", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `select n.nspname || '.' || p.proname as name,
                pg_get_function_arguments(p.oid) as args,
                pg_get_function_result(p.oid) as result
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where p.prosecdef and ${USER_SCHEMAS}
           and has_function_privilege('stockroom_app', p.oid, 'execute')
         order by 1`,
      ),
    );
    expect(rows).toEqual([
      // Step 20: the Stripe webhook's lookup, one company id for one exact
      // Checkout session id (migration 0019).
      { name: "public.company_for_checkout_session", args: "session text", result: "text" },
      { name: "public.pending_event_orgs", args: "", result: "SETOF text" },
    ]);
  });

  it("the connector can read no view without security_invoker, and no materialized view", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `select n.nspname || '.' || c.relname as name, c.relkind as kind
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where ${USER_SCHEMAS}
           and has_table_privilege('stockroom_app', c.oid, 'select')
           and (c.relkind = 'm'
                or (c.relkind = 'v' and not coalesce(c.reloptions && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'], false)))`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("the owner can't TRUNCATE a business table either", async () => {
    for (const table of TABLES) {
      await expect(
        withOwnerDb(async (db) => {
          await db.query("begin");
          try {
            await db.query(`truncate ${table} cascade`);
          } finally {
            await db.query("rollback");
          }
        }),
        table,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("every table has row-level security enabled and forced", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `select relname as name, relrowsecurity as enabled, relforcerowsecurity as forced
         from pg_class where relname = any($1) and relnamespace = 'public'::regnamespace order by relname`,
        [[...TABLES]],
      ),
    );
    expect(rows).toEqual([...TABLES].sort().map((name) => ({ name, enabled: true, forced: true })));
  });

  // Not just the five above: any table a later migration adds with an
  // org_id column (tenants in 0007, company_settings in 0009, the policy
  // tables in 0010, company_playbook in 0012, the import tables in 0014, and whatever comes next) must be guarded the same way,
  // or this fails.
  it("every table with an org_id column has row-level security forced and the tenant_isolation policy", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ name: string; enabled: boolean; forced: boolean; policy: boolean }>(
        `select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
                exists (select 1 from pg_policies p
                         where p.schemaname = 'public' and p.tablename = c.relname and p.policyname = 'tenant_isolation') as policy
           from pg_class c
           join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
          where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
          order by c.relname`,
      ),
    );
    expect(rows.map((row) => row.name)).toEqual(expect.arrayContaining([...TABLES, "company_settings", "company_playbook", "tenants", "policy_documents", "policy_passages", "imports", "import_rows", "sales_reports", "event_outbox", "event_subscribers", "audit_log", "company_plans", "checkout_sessions", "stripe_events"]),
    );
    for (const row of rows) expect(row, row.name).toEqual({ name: row.name, enabled: true, forced: true, policy: true });
  });
});
