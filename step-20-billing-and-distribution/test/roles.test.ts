import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { withOwnerDb } from "./owner-db";

// The connector role stockroom_app, as migration 0005 made it on this run's
// fresh branch. The Worker connects as it, so its powers are the Worker's
// powers: if one of these fails, a bug in a tool could do more than read and
// add orders.

const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items"];

// Runs a statement as the connector inside a transaction that is always
// rolled back, so a check that wrongly succeeds still changes nothing.
async function tryAsConnector(sql: string): Promise<unknown> {
  return withDb("HYPERDRIVE", async (db) => {
    await db.query("begin");
    try {
      return await db.query(sql);
    } finally {
      await db.query("rollback");
    }
  });
}

describe("the connector role's attributes", () => {
  it("has no BYPASSRLS, so row-level security binds it", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ rolbypassrls: boolean }>("select rolbypassrls from pg_roles where rolname = 'stockroom_app'"),
    );
    // Exactly one row: a missing role must fail here too, not pass silently.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.rolbypassrls).toBe(false);
  });

  it("is not a superuser and can't create roles or databases", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query("select rolsuper, rolcreaterole, rolcreatedb, rolreplication from pg_roles where rolname = 'stockroom_app'"),
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false });
  });

  it("is not in neon_superuser, which would bring BYPASSRLS with it", async () => {
    // Membership in any role at all, so a role made in the Neon console (or
    // a later grant) shows up here.
    const { rows } = await withOwnerDb((db) =>
      db.query<{ rolname: string }>(
        `select g.rolname from pg_auth_members m
           join pg_roles g on g.oid = m.roleid
           join pg_roles r on r.oid = m.member
          where r.rolname = 'stockroom_app'`,
      ),
    );
    expect(rows.map((row) => row.rolname)).toEqual([]);
  });
});

describe("what the connector may do", () => {
  it("reads every business table", async () => {
    for (const table of BUSINESS_TABLES) {
      await expect(tryAsConnector(`select count(*) from ${table}`), table).resolves.toBeDefined();
    }
  });

  it("may insert orders and order lines, save company settings and playbooks, replace policy documents, record imports, reports, events and billing, and nothing else", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ table_name: string; privilege_type: string }>(
        `select table_name, privilege_type from information_schema.role_table_grants
          where grantee = 'stockroom_app' and privilege_type <> 'SELECT'
          order by table_name, privilege_type`,
      ),
    );
    expect(rows).toEqual([
      // Step 16 (0018): the audit log is append-only: insert, never update or delete.
      { table_name: "audit_log", privilege_type: "INSERT" },
      // Step 20 (0019): upgrade_plan records each Checkout session, and the
      // Stripe webhook marks it completed. Never deleted: it is the record
      // the webhook finds the company by.
      { table_name: "checkout_sessions", privilege_type: "INSERT" },
      { table_name: "checkout_sessions", privilege_type: "UPDATE" },
      // The webhook creates a company's plan row once, then changes it.
      { table_name: "company_plans", privilege_type: "INSERT" },
      { table_name: "company_plans", privilege_type: "UPDATE" },
      // update_company_playbook creates the row once, then replaces it (0012).
      { table_name: "company_playbook", privilege_type: "INSERT" },
      { table_name: "company_playbook", privilege_type: "UPDATE" },
      // update_company_settings creates the row once, then changes it (0009).
      { table_name: "company_settings", privilege_type: "INSERT" },
      { table_name: "company_settings", privilege_type: "UPDATE" },
      // Step 15 (0017): the outbox is written with each order and emptied of
      // old published events; its one UPDATE is a column grant on
      // published_at, which this table of whole-table grants doesn't list.
      // The subscriber index gains and loses rows, never changes one.
      { table_name: "event_outbox", privilege_type: "DELETE" },
      { table_name: "event_outbox", privilege_type: "INSERT" },
      { table_name: "event_subscribers", privilege_type: "DELETE" },
      { table_name: "event_subscribers", privilege_type: "INSERT" },
      // bulk_import_orders records an import, the queue consumer updates its
      // status and writes each row once, saved or failed (0014).
      { table_name: "import_rows", privilege_type: "INSERT" },
      { table_name: "imports", privilege_type: "INSERT" },
      { table_name: "imports", privilege_type: "UPDATE" },
      { table_name: "order_items", privilege_type: "INSERT" },
      { table_name: "orders", privilege_type: "INSERT" },
      // add_policy_document upserts a document and swaps its passages (0010).
      // No UPDATE on passages: they are deleted and inserted again.
      { table_name: "policy_documents", privilege_type: "DELETE" },
      { table_name: "policy_documents", privilege_type: "INSERT" },
      { table_name: "policy_documents", privilege_type: "UPDATE" },
      { table_name: "policy_passages", privilege_type: "DELETE" },
      { table_name: "policy_passages", privilege_type: "INSERT" },
      // generate_sales_report records a report, and the SalesReportWorkflow
      // moves it along and saves its totals (0015). No DELETE.
      { table_name: "sales_reports", privilege_type: "INSERT" },
      { table_name: "sales_reports", privilege_type: "UPDATE" },
      // Step 20 (0019): the webhook records each Stripe event once, then its
      // outcome. No DELETE.
      { table_name: "stripe_events", privilege_type: "INSERT" },
      { table_name: "stripe_events", privilege_type: "UPDATE" },
    ]);
  });
});

describe("what the connector may not do", () => {
  const denied = /permission denied|must be owner/;

  it("can't create a table", async () => {
    await expect(tryAsConnector("create table sneaky (id int)")).rejects.toThrow(denied);
  });

  it("can't change or drop a business table", async () => {
    await expect(tryAsConnector("alter table orders add column note text")).rejects.toThrow(denied);
    await expect(tryAsConnector("drop table order_items")).rejects.toThrow(denied);
  });

  it("can't update, delete or truncate business rows", async () => {
    await expect(tryAsConnector("update products set list_price = 0")).rejects.toThrow(denied);
    await expect(tryAsConnector("delete from orders")).rejects.toThrow(denied);
    await expect(tryAsConnector("truncate order_items")).rejects.toThrow(denied);
  });

  it("can't change, delete or empty the audit log (step 16)", async () => {
    await expect(tryAsConnector("update audit_log set outcome = 'ok'")).rejects.toThrow(denied);
    await expect(tryAsConnector("delete from audit_log")).rejects.toThrow(denied);
    await expect(tryAsConnector("truncate audit_log")).rejects.toThrow(denied);
  });

  it("can't read the migration record or the staging tables it doesn't need", async () => {
    await expect(tryAsConnector("select * from schema_migrations")).rejects.toThrow(denied);
    await expect(tryAsConnector("select * from staging.orders_2nf")).rejects.toThrow(denied);
  });

  it("can't give itself more powers", async () => {
    await expect(tryAsConnector("alter role stockroom_app bypassrls")).rejects.toThrow(/permission denied|must have/);
  });
});
