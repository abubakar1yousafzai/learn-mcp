import { DATABASES, type DatabaseBinding, isDatabaseBinding, SHARED_DATABASE } from "../../db/databases";
import type { Tier } from "../tenant/context";
import { withDb } from "./client";

// The tenant router: the one place that knows which database holds a
// company's data. Tools never see it. They call forTenant (src/db/tenant.ts),
// which opens a transaction on the database named here, so the same tool code
// runs unchanged for a shared-tier and an enterprise company.
//
// Where a company lives is a row in the tenants table, in the shared
// database (migration 0002). Stockroom Inventory has only the shared
// database today, so every company resolves to it; a row naming any other
// database is refused (PlacementError), never quietly sent to the shared one. It is read on every request, never cached: a
// stale answer could send a company's writes to the database it just left.

export type Placement = { tier: Tier; database: DatabaseBinding };

// Every company starts here.
const SHARED: Placement = { tier: "shared", database: SHARED_DATABASE };

// A tenants row the Worker won't act on. The request is refused rather than
// sent to the shared database by default: an enterprise company's data must
// never be written next to everyone else's because of a typo in a row.
export class PlacementError extends Error {}

// The tier a configured database is for. Widened to both tiers, because
// today's list (db/databases.ts) holds only the shared one.
const tierOf = (binding: DatabaseBinding): "shared" | "enterprise" => DATABASES[binding].tier;

export async function placementOf(orgId: string): Promise<Placement> {
  if (orgId === "") throw new PlacementError("placementOf needs a company id.");

  const row = await withDb(SHARED_DATABASE, async (db) => {
    // The tenants table has row-level security too, so set the company for
    // this transaction exactly as forTenant does: it can read only its own row.
    await db.query("begin");
    try {
      await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows } = await db.query<{ tier: string; database_binding: string | null }>(
        "select tier, database_binding from tenants where org_id = $1",
        [orgId],
      );
      await db.query("commit");
      return rows[0];
    } catch (error) {
      await db.query("rollback").catch(() => {});
      throw error;
    }
  });

  if (!row || row.tier === "shared") return SHARED;

  // Enterprise: the binding must be one this code knows, and one meant for a
  // dedicated database (never the shared one under another name).
  const binding = row.database_binding;
  if (row.tier !== "enterprise" || !isDatabaseBinding(binding) || tierOf(binding) !== "enterprise") {
    throw new PlacementError(
      `The tenants row for this company names a database this server doesn't have (${String(binding)}).`,
    );
  }
  return { tier: "enterprise", database: binding };
}
