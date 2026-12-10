import type { ServerContext } from "@modelcontextprotocol/server";
import { forTenant } from "../db/tenant";
import { tenantOf } from "../tenant/context";

// The imports table (migration 0014), for the tool side. Everything goes
// through forTenant, so the company comes from the verified token and
// row-level security applies; org_id in each query is the second guard.

// Records a new import as queued, before any message is sent, so the
// consumer always finds the import its messages name.
export async function recordImport(
  ctx: ServerContext,
  importId: string,
  totalRows: number,
  batches: number,
): Promise<void> {
  const { orgId, userId } = tenantOf(ctx);
  await forTenant(ctx, (db) =>
    db.query(
      `insert into imports (org_id, import_id, user_id, total_rows, batches)
       values ($1, $2, $3, $4, $5)`,
      [orgId, importId, userId, totalRows, batches],
    ),
  );
}

// Marks an import failed with a reason for the user, when its messages could
// not be queued. Nothing was written for it, so there is nothing to undo.
export async function markImportFailed(ctx: ServerContext, importId: string, reason: string): Promise<void> {
  const { orgId } = tenantOf(ctx);
  await forTenant(ctx, (db) =>
    db.query(
      `update imports set status = 'failed', reason = $3, finished_at = now()
       where org_id = $1 and import_id = $2`,
      [orgId, importId, reason],
    ),
  );
}
