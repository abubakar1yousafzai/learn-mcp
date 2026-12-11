import type { ServerContext } from "@modelcontextprotocol/server";
import { forTenant } from "../db/tenant";
import { type ImportStatus, type ImportSummary, STATUS_LIMITS } from "../schemas/imports";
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

// ---- get_import_status ---------------------------------------------------------
//
// Only the caller's own imports: user_id is the caller's, from the token,
// as well as the company. Another user's import, another company's, and an
// id that doesn't exist all give the same answer (undefined), so the tool
// can't reveal which imports exist.

type SummaryRow = {
  import_id: string;
  status: ImportSummary["status"];
  total_rows: number;
  rows_saved: number;
  rows_failed: number;
  reason: string | null;
  created_at: Date;
  finished_at: Date | null;
};

const SUMMARY_SELECT = `
  select i.import_id, i.status, i.total_rows, i.reason, i.created_at, i.finished_at,
         count(r.row_no) filter (where r.status = 'saved')::int  as rows_saved,
         count(r.row_no) filter (where r.status = 'failed')::int as rows_failed
  from imports i
  left join import_rows r on r.org_id = i.org_id and r.import_id = i.import_id
  where i.org_id = $1 and i.user_id = $2`;

const toSummary = (row: SummaryRow): ImportSummary => ({
  import_id: row.import_id,
  status: row.status,
  finished: row.status !== "queued" && row.status !== "running",
  total_rows: row.total_rows,
  rows_saved: row.rows_saved,
  rows_failed: row.rows_failed,
  rows_waiting: row.total_rows - row.rows_saved - row.rows_failed,
  reason: row.reason,
  created_at: row.created_at.toISOString(),
  finished_at: row.finished_at?.toISOString() ?? null,
});

export async function importStatus(ctx: ServerContext, importId: string): Promise<ImportStatus | undefined> {
  const { orgId, userId } = tenantOf(ctx);
  return forTenant(ctx, async (db) => {
    const found = await db.query<SummaryRow>(
      `${SUMMARY_SELECT} and i.import_id = $3 group by i.org_id, i.import_id`,
      [orgId, userId, importId],
    );
    const row = found.rows[0];
    if (!row) return undefined;
    const summary = toSummary(row);

    const failed = await db.query<{ row_no: number; reason: string }>(
      `select row_no, reason from import_rows
       where org_id = $1 and import_id = $2 and status = 'failed'
       order by row_no limit $3`,
      [orgId, importId, STATUS_LIMITS.failedShown],
    );
    // Only when the list above is cut short: the reasons, grouped.
    const reasons =
      summary.rows_failed > STATUS_LIMITS.failedShown
        ? await db.query<{ reason: string; rows: number }>(
            `select reason, count(*)::int as rows from import_rows
             where org_id = $1 and import_id = $2 and status = 'failed'
             group by reason order by count(*) desc, reason limit $3`,
            [orgId, importId, STATUS_LIMITS.reasonsShown],
          )
        : { rows: [] };

    return { ...summary, failed_rows: failed.rows, failure_reasons: reasons.rows };
  });
}

export async function recentImports(ctx: ServerContext): Promise<ImportSummary[]> {
  const { orgId, userId } = tenantOf(ctx);
  return forTenant(ctx, async (db) => {
    const { rows } = await db.query<SummaryRow>(
      `${SUMMARY_SELECT} group by i.org_id, i.import_id order by i.created_at desc limit $3`,
      [orgId, userId, STATUS_LIMITS.recent],
    );
    return rows.map(toSummary);
  });
}
