import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { withOwnerDb } from "./owner-db";

// The connector role stockroom_app, as migration 0001 made it on this run's
// fresh branch. The Worker connects as it, so its powers are the Worker's
// powers: if one of these fails, a bug in a tool could do more than the
// grants below allow.

const BUSINESS_TABLES = [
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
];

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

  it("may write only what the tools need, and nothing else", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ table_name: string; privilege_type: string }>(
        `select table_name, privilege_type from information_schema.role_table_grants
          where grantee = 'stockroom_app' and privilege_type <> 'SELECT'
          order by table_name, privilege_type`,
      ),
    );
    // Sorted here, not by the database, so its collation can't change the order.
    const key = (r: { table_name: string; privilege_type: string }) => `${r.table_name} ${r.privilege_type}`;
    expect(rows.map(key).sort()).toEqual(
      [
        // 0004: the audit log is append-only: insert, never update or delete.
        "audit_log INSERT",
        // 0003: update_company_settings creates the row once, then changes it.
        "company_settings INSERT",
        "company_settings UPDATE",
        // 0005: products, suppliers and orders are added and changed, never
        // deleted; order lines and stock movements are written once, never
        // changed (a mistake is corrected by another movement).
        "products INSERT",
        "products UPDATE",
        "purchase_order_lines INSERT",
        "purchase_orders INSERT",
        "purchase_orders UPDATE",
        "stock_movements INSERT",
        "suppliers INSERT",
        "suppliers UPDATE",
        // 0006: replacing a return-rules document deletes its old passages.
        "rule_documents DELETE",
        "rule_documents INSERT",
        "rule_documents UPDATE",
        "rule_passages DELETE",
        "rule_passages INSERT",
      ].sort(),
    );
  });
});

describe("what the connector may not do", () => {
  const denied = /permission denied|must be owner/;

  it("can't create a table", async () => {
    await expect(tryAsConnector("create table sneaky (id int)")).rejects.toThrow(denied);
  });

  it("can't change or drop a business table", async () => {
    await expect(tryAsConnector("alter table company_settings add column note text")).rejects.toThrow(denied);
    await expect(tryAsConnector("drop table company_settings")).rejects.toThrow(denied);
  });

  it("can't delete or truncate business rows, or write the tenants table", async () => {
    await expect(tryAsConnector("delete from company_settings")).rejects.toThrow(denied);
    await expect(tryAsConnector("truncate company_settings")).rejects.toThrow(denied);
    await expect(tryAsConnector("update tenants set tier = 'shared'")).rejects.toThrow(denied);
    await expect(tryAsConnector("delete from tenants")).rejects.toThrow(denied);
  });

  it("can't change, delete or empty the audit log", async () => {
    await expect(tryAsConnector("update audit_log set outcome = 'ok'")).rejects.toThrow(denied);
    await expect(tryAsConnector("delete from audit_log")).rejects.toThrow(denied);
    await expect(tryAsConnector("truncate audit_log")).rejects.toThrow(denied);
  });

  it("can't read the migration record", async () => {
    await expect(tryAsConnector("select * from schema_migrations")).rejects.toThrow(denied);
  });

  it("can't give itself more powers", async () => {
    await expect(tryAsConnector("alter role stockroom_app bypassrls")).rejects.toThrow(/permission denied|must have/);
  });
});
