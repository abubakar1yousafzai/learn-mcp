import type { ServerContext } from "@modelcontextprotocol/server";
import type { Client } from "pg";
// Step 17: the connection type for code outside src/db/ that is handed one
// (a tool's query helpers), so it never imports the driver itself
// (ARCHITECTURE.md, rule 4).
export type { ClientBase as DbClient } from "pg";
import { tenantOf } from "../tenant/context";
import { type DatabaseBinding, SHARED_DATABASE } from "../../db/databases";
import { withDb } from "./client";

// The only way a tool reaches the database (book lesson 19.9).
//
// Each call gets its own transaction, and the company is set inside it:
//   begin
//   select set_config('app.tenant_id', $1, true)   -- true: this transaction only
//   ...the tool's queries...
//   commit
// Row-level security (migration 0006) then shows and accepts only that
// company's rows.
//
// Why per transaction, never per connection: Hyperdrive lends a connection
// for one transaction and hands it to someone else after. A company set for
// the connection could still be there for the next caller; one set with
// is_local = true ends with this transaction, commit or rollback.
//
// The company is a query parameter ($1), never pasted into the SQL, and it
// always comes from the verified token (tenantOf), never from tool input.
//
// Usage, inside a tool:
//   const rows = await forTenant(ctx, async (db) => (await db.query(sql, [orgId, ...])).rows);
// Queries still say `where org_id = $1` too: row-level security is the second
// guard, not the only one (see NOTES.md for which check catches what).
//
// Which database: the one the tenant router chose for this company when the
// request came in (tenantOf(ctx).database, see src/db/router.ts). The shared
// database for a shared-tier company, its own for an enterprise one. The
// tool's code is the same either way and never learns which it got.
//
// Step 19: `snapshot` is for reading several related figures. Every query in
// `work` then sees the data as it was at the first one, and none can write.
export type TenantOptions = { snapshot?: boolean };

export async function forTenant<T>(ctx: ServerContext, work: (db: Client) => Promise<T>, options?: TenantOptions): Promise<T> {
  const { orgId, database } = tenantOf(ctx);
  return withTenant(orgId, work, database, options);
}

// The same, for a company id already known to be verified. forTenant is the
// one tools use. This one is for the tests and for background work (the
// step 12 queue consumer), which has no request: it passes the company and
// database it has just checked (resolveEnvelope, or placementOf for the
// dead-letter queue), never values read from a message unchecked.
export async function withTenant<T>(
  orgId: string,
  work: (db: Client) => Promise<T>,
  database: DatabaseBinding = SHARED_DATABASE,
  { snapshot = false }: TenantOptions = {},
): Promise<T> {
  if (orgId === "") throw new Error("withTenant needs a company id.");
  return withDb(database, async (db) => {
    await db.query(snapshot ? "begin isolation level repeatable read, read only" : "begin");
    try {
      await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(db);
      await db.query("commit");
      return result;
    } catch (error) {
      // If the connection itself died there is nothing to undo, and the
      // original error is the one worth reporting.
      await db.query("rollback").catch(() => {});
      throw error;
    }
  });
}
