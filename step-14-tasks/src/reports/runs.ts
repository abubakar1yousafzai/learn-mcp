import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { errorForLog } from "../db/log-error";
import { forTenant } from "../db/tenant";
import {
  type ApprovalPayload,
  REPORT_APPROVAL,
  type ReportDetail,
  type ReportParams,
  type ReportStatus,
  REPORT_STATUS_LIMITS,
  type ReportSummary,
  type ReportTotals,
} from "../schemas/reports";
import { tenantOf } from "../tenant/context";
import { tenantEnvelope, tenantWorkflowId } from "../tenant/names";

// The tool side of sales report runs (step 13): start one, and read where
// one stands. The only place outside the Workflow class that touches the
// SALES_REPORT binding (test/architecture.test.ts).
//
// Who sees what: a run belongs to the user who started it, in their
// company. Every lookup starts in Neon, through forTenant (the company from
// the verified token, row-level security on), and also filters by the
// caller's user_id. Only a run found there is then looked up in Workflows,
// by an instance id built from the caller's own company
// (tenantWorkflowId). So a run id from another user or company finds
// nothing, and gets the same answer as an id that never existed.

// cf's generated types leave a bindings.workflow() binding untyped (as with
// USER_STATE); this names its params.
const workflow = () => env.SALES_REPORT as Workflow<ReportParams>;

// "2026-11" -> the 12 months ending with it: 2025-12-01 to 2026-12-01
// (the end is the first day after the period, as the Workflow expects).
export function periodEnding(endMonth: string): { periodStart: string; periodEnd: string } {
  const [year, month] = endMonth.split("-").map(Number) as [number, number];
  const firstOf = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}-01`;
  const endYear = month === 12 ? year + 1 : year;
  const endMonthNo = month === 12 ? 1 : month + 1;
  return { periodStart: firstOf(endYear - 1, endMonthNo), periodEnd: firstOf(endYear, endMonthNo) };
}

// The last whole month before `now`, in UTC: the default end of a report,
// so it never covers a month that is still going.
export function lastWholeMonth(now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return d.toISOString().slice(0, 7);
}

// "2026-12-01" (exclusive end) -> "2026-11" (the last month included)
const lastMonthOf = (periodEnd: string) => {
  const d = new Date(`${periodEnd}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
};

// ---- start ---------------------------------------------------------------------

export class RunNotStarted extends Error {}

// Records the run in Neon, then creates its Workflow instance, and returns
// at once: the work happens in the background.
//
// The params are the step 7 tenant envelope (company, user, request; no
// role, which the Workflow reads again itself) plus a new run id and the
// period. All from the verified token or made here, none from tool input
// except the period, which the tool has already checked.
export async function startReportRun(
  ctx: ServerContext,
  period: { periodStart: string; periodEnd: string },
): Promise<{ runId: string }> {
  const { orgId, userId } = tenantOf(ctx);
  const runId = crypto.randomUUID();
  const params: ReportParams = { tenant: tenantEnvelope(ctx), reportId: runId, ...period };

  // Recorded first, so get_report_status finds the run from the very first
  // moment, before Workflows has even started it.
  await forTenant(ctx, (db) =>
    db.query(
      `insert into sales_reports (org_id, report_id, user_id, period_start, period_end, current_step)
       values ($1, $2, $3, $4, $5, 'starting')`,
      [orgId, runId, userId, period.periodStart, period.periodEnd],
    ),
  );

  try {
    await workflow().create({ id: tenantWorkflowId(ctx, runId), params });
  } catch (error) {
    // No instance, so nothing will ever run: say so in the record rather
    // than leave a report "running" forever.
    console.error(JSON.stringify({ event: "report_create_error", runId, orgId, error: errorForLog(error) }));
    await forTenant(ctx, (db) =>
      db.query(
        `update sales_reports
           set status = 'failed', reason = 'The report could not be started. Nothing was done.',
               current_step = null, updated_at = now()
         where org_id = $1 and report_id = $2 and status = 'running'`,
        [orgId, runId],
      ),
    ).catch((markError) =>
      console.error(JSON.stringify({ event: "report_mark_failed_error", runId, error: errorForLog(markError) })),
    );
    throw new RunNotStarted("The Workflow instance could not be created.");
  }
  return { runId };
}

// ---- status --------------------------------------------------------------------

type ReportRow = {
  report_id: string;
  status: ReportStatus;
  current_step: string | null;
  period_start: string;
  period_end: string;
  reason: string | null;
  totals: ReportTotals | null;
  summary: string | null;
  created_at: Date;
  updated_at: Date;
};

// Dates as text, so "2025-12-01" never shifts a day in a time zone.
const REPORT_SELECT = `
  select report_id, status, current_step, period_start::text, period_end::text,
         reason, totals, summary, created_at, updated_at
  from sales_reports
  where org_id = $1 and user_id = $2`;

const toSummary = (row: ReportRow): ReportSummary => ({
  run_id: row.report_id,
  status: row.status,
  finished: row.status !== "running",
  current_step: row.status === "running" ? row.current_step : null,
  period_start: row.period_start.slice(0, 7),
  period_end: lastMonthOf(row.period_end),
  error: row.reason,
  created_at: row.created_at.toISOString(),
  updated_at: row.updated_at.toISOString(),
});

const dollars = (cents: number) => Math.round(cents) / 100;

function toDetail(row: ReportRow): ReportDetail {
  const t = row.totals;
  const best = t?.byMonth.reduce<ReportTotals["byMonth"][number] | null>(
    (a, b) => (b.revenueCents > (a?.revenueCents ?? 0) ? b : a),
    null,
  );
  return {
    ...toSummary(row),
    summary: row.summary,
    totals: t
      ? {
          orders: t.orders,
          units: t.units,
          revenue: dollars(t.revenueCents),
          best_month: best ? { month: best.month, revenue: dollars(best.revenueCents) } : null,
          top_products: t.byProduct.slice(0, REPORT_STATUS_LIMITS.top).map((p) => ({ name: p.name, revenue: dollars(p.revenueCents) })),
          top_customers: t.byCustomer.slice(0, REPORT_STATUS_LIMITS.top).map((c) => ({ name: c.name, revenue: dollars(c.revenueCents) })),
        }
      : null,
  };
}

// A run Neon still shows as running may have stopped in Workflows (its
// retries ran out, or it was terminated in the dashboard): then its own
// status is the truth. Read only for a run already found as the caller's.
async function withRunError(ctx: ServerContext, detail: ReportDetail): Promise<ReportDetail> {
  if (detail.status !== "running") return detail;
  let status: InstanceStatus;
  try {
    status = await (await workflow().get(tenantWorkflowId(ctx, detail.run_id))).status();
  } catch (error) {
    // Not created yet, or Workflows can't be reached: what Neon says stands.
    console.error(JSON.stringify({ event: "report_status_error", runId: detail.run_id, error: errorForLog(error) }));
    return detail;
  }
  if (status.status === "errored" || status.status === "terminated") {
    const why = status.error ? `${status.error.name}: ${status.error.message}` : status.status;
    return {
      ...detail,
      finished: true,
      error: `The run stopped at step ${detail.current_step ?? "unknown"} (${why.slice(0, 200)}). Start a new report.`,
    };
  }
  return detail;
}

export async function reportRunStatus(ctx: ServerContext, runId: string): Promise<ReportDetail | undefined> {
  const { orgId, userId } = tenantOf(ctx);
  const row = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<ReportRow>(`${REPORT_SELECT} and report_id = $3`, [orgId, userId, runId]);
    return rows[0];
  });
  if (!row) return undefined;
  return withRunError(ctx, toDetail(row));
}

export async function recentReportRuns(ctx: ServerContext): Promise<ReportSummary[]> {
  const { orgId, userId } = tenantOf(ctx);
  return forTenant(ctx, async (db) => {
    const { rows } = await db.query<ReportRow>(`${REPORT_SELECT} order by created_at desc limit $3`, [
      orgId,
      userId,
      REPORT_STATUS_LIMITS.recent,
    ]);
    return rows.map(toSummary);
  });
}

// ---- approve (prompt 5) --------------------------------------------------------

export type ApproveResult =
  | { kind: "sent" }
  | { kind: "already_published" }
  | { kind: "not_found" }
  | { kind: "own_report" }
  | { kind: "not_ready"; status: ReportStatus };

// Sends the approval event to a run of the caller's company. The tool has
// already checked the caller is an admin (their role on this request); the
// run checks again, in D1, right before it publishes.
//
// Any admin of the company may approve any report of the company, except
// their own: the run is found by company only (not by user), through
// forTenant, so another company's run id finds nothing. The event goes to an
// instance id built from the caller's own company.
export async function approveReportRun(ctx: ServerContext, runId: string): Promise<ApproveResult> {
  const { orgId, userId, requestId } = tenantOf(ctx);
  const row = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<{ user_id: string; status: ReportStatus }>(
      "select user_id, status from sales_reports where org_id = $1 and report_id = $2",
      [orgId, runId],
    );
    return rows[0];
  });
  if (!row) return { kind: "not_found" };
  if (row.user_id === userId) return { kind: "own_report" };
  if (row.status === "published") return { kind: "already_published" };
  if (row.status !== "awaiting_approval") return { kind: "not_ready", status: row.status };

  const payload: ApprovalPayload = { approverUserId: userId, requestId };
  const instance = await workflow().get(tenantWorkflowId(ctx, runId));
  // Sending it twice is harmless: the run takes the first, and nothing
  // waits for a second.
  await instance.sendEvent({ type: REPORT_APPROVAL.eventType, payload });
  return { kind: "sent" };
}
