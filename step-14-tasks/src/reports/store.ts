import type { Client } from "pg";
import type { DatabaseBinding } from "../../db/databases";
import { withTenant } from "../db/tenant";
import { type OrderLine, type OrderPage, REPORT_LIMITS, type ReportParams, type ReportTotals } from "../schemas/reports";

// The sales_reports table (migration 0015), for the Workflow side. The
// Workflow has no request, so it can't use forTenant: it passes the company
// from its params and the database its first step looked up for that
// company (resolveEnvelope), never a value it hasn't checked. withTenant
// still opens a transaction with the company set, so row-level security
// applies to every query here, and org_id in each query is the second guard.
//
// Every write is guarded by the status it expects (`where status = ...`), so
// running it a second time, after a retry or a replay, changes nothing.

// The report row, created as running. The tool may already have made it
// (prompt 4); then only current_step moves on, and only while it is still
// running, so a replay of this step can't reopen a finished report.
export async function startReport(database: DatabaseBinding, p: ReportParams): Promise<void> {
  const { orgId, userId } = p.tenant;
  await withTenant(
    orgId,
    (db) =>
      db.query(
        `insert into sales_reports (org_id, report_id, user_id, period_start, period_end, current_step)
         values ($1, $2, $3, $4, $5, 'check-starter')
         on conflict (org_id, report_id) do update
           set current_step = excluded.current_step, updated_at = now()
           where sales_reports.status = 'running'`,
        [orgId, p.reportId, userId, p.periodStart, p.periodEnd],
      ),
    database,
  );
}

// Stops a report that may not exist yet (the starter was refused before it
// was made) or is still running. A report already finished keeps its status.
export async function stopReport(
  database: DatabaseBinding,
  p: ReportParams,
  status: "refused" | "failed",
  reason: string,
): Promise<void> {
  const { orgId, userId } = p.tenant;
  await withTenant(
    orgId,
    (db) =>
      db.query(
        `insert into sales_reports (org_id, report_id, user_id, period_start, period_end, status, reason)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (org_id, report_id) do update
           set status = excluded.status, reason = excluded.reason, current_step = null, updated_at = now()
           where sales_reports.status = 'running'`,
        [orgId, p.reportId, userId, p.periodStart, p.periodEnd, status, reason],
      ),
    database,
  );
}

type LineRow = {
  order_id: number;
  product_id: number;
  customer_id: number;
  month: string;
  product_name: string;
  customer_name: string;
  units: number;
  cents: number;
};

// One page of order lines in the period, in a fixed order (order_id, then
// product_id: the table's key), starting after `after`. The next page starts
// where this one ended (keyset paging), so a page is the same rows however
// many times it is read, unlike OFFSET, which shifts when rows are added.
//
// It also records the step for status checks; writing the same value again
// on a retry is harmless.
export async function readOrdersPage(
  database: DatabaseBinding,
  p: ReportParams,
  after: { orderId: number; productId: number },
  stepName: string,
): Promise<OrderPage> {
  const { orgId } = p.tenant;
  return withTenant(
    orgId,
    async (db) => {
      await db.query(
        `update sales_reports set current_step = $3, updated_at = now()
         where org_id = $1 and report_id = $2 and status = 'running'`,
        [orgId, p.reportId, stepName],
      );
      // One more row than a page, to know whether another page follows.
      const { rows } = await db.query<LineRow>(
        `select oi.order_id, oi.product_id, o.customer_id,
                to_char(o.order_date, 'YYYY-MM') as month,
                pr.name as product_name, c.name as customer_name,
                oi.quantity as units,
                round(oi.quantity * oi.unit_price * 100)::int as cents
         from order_items oi
         join orders o     on o.org_id = oi.org_id and o.order_id = oi.order_id
         join products pr  on pr.org_id = oi.org_id and pr.product_id = oi.product_id
         join customers c  on c.org_id = o.org_id and c.customer_id = o.customer_id
         where oi.org_id = $1
           and o.order_date >= $2 and o.order_date < $3
           and (oi.order_id, oi.product_id) > ($4, $5)
         order by oi.order_id, oi.product_id
         limit $6`,
        [orgId, p.periodStart, p.periodEnd, after.orderId, after.productId, REPORT_LIMITS.pageSize + 1],
      );
      const more = rows.length > REPORT_LIMITS.pageSize;
      const page = more ? rows.slice(0, REPORT_LIMITS.pageSize) : rows;
      const lines: OrderLine[] = page.map((r) => ({
        orderId: r.order_id,
        productId: r.product_id,
        customerId: r.customer_id,
        month: r.month,
        productName: r.product_name,
        customerName: r.customer_name,
        units: r.units,
        cents: r.cents,
      }));
      const last = lines.at(-1);
      return { lines, next: more && last ? { orderId: last.orderId, productId: last.productId } : null };
    },
    database,
  );
}

// Saves the totals and marks the report ready for approval. Only a running
// report is changed, so a second run of this step (the first one's commit
// landed but its answer was lost) finds it already saved and leaves it.
// Returns the status the report has afterwards.
export async function saveReport(
  database: DatabaseBinding,
  p: ReportParams,
  totals: ReportTotals,
  summary: string,
): Promise<string> {
  const { orgId } = p.tenant;
  return withTenant(
    orgId,
    async (db) => {
      await db.query(
        `update sales_reports
           set status = 'awaiting_approval', totals = $3, summary = $4,
               current_step = 'wait-for-approval', updated_at = now()
         where org_id = $1 and report_id = $2 and status = 'running'`,
        [orgId, p.reportId, JSON.stringify(totals), summary],
      );
      const { rows } = await db.query<{ status: string }>(
        "select status from sales_reports where org_id = $1 and report_id = $2",
        [orgId, p.reportId],
      );
      return rows[0]?.status ?? "missing";
    },
    database,
  );
}

// ---- after the approval (prompt 5) ---------------------------------------------
//
// The run's last write: published, refused or expired. Only a report still
// awaiting approval is changed, so a second run of the step (its commit
// landed but the answer was lost) finds it already finished and writes
// nothing. Returns the status the report has afterwards.
export async function finishReport(
  database: DatabaseBinding,
  p: ReportParams,
  end: { status: "published"; approvedBy: string } | { status: "refused" | "expired"; reason: string },
): Promise<string> {
  const { orgId } = p.tenant;
  return withTenant(
    orgId,
    async (db) => {
      if (end.status === "published") {
        await db.query(
          `update sales_reports
             set status = 'published', approved_by = $3, published_at = now(), current_step = null, updated_at = now()
           where org_id = $1 and report_id = $2 and status = 'awaiting_approval'`,
          [orgId, p.reportId, end.approvedBy],
        );
      } else {
        await db.query(
          `update sales_reports
             set status = $3, reason = $4, current_step = null, updated_at = now()
           where org_id = $1 and report_id = $2 and status = 'awaiting_approval'`,
          [orgId, p.reportId, end.status, end.reason],
        );
      }
      const { rows } = await db.query<{ status: string }>(
        "select status from sales_reports where org_id = $1 and report_id = $2",
        [orgId, p.reportId],
      );
      return rows[0]?.status ?? "missing";
    },
    database,
  );
}

// ---- confirming a large report (step 14) ---------------------------------------
//
// A report over more than 12 months waits for the user to confirm its size
// before it reads anything. Both writes are guarded by the status they
// expect, like every write here, so a step that runs twice changes nothing
// the second time. Each returns the status the report has afterwards.

// running -> awaiting_confirmation (the task shows input_required).
export async function askConfirmation(database: DatabaseBinding, p: ReportParams): Promise<string> {
  const { orgId } = p.tenant;
  return withTenant(
    orgId,
    async (db) => {
      await db.query(
        `update sales_reports
           set status = 'awaiting_confirmation', current_step = 'wait-for-confirmation', updated_at = now()
         where org_id = $1 and report_id = $2 and status = 'running'`,
        [orgId, p.reportId],
      );
      return statusOf(db, orgId, p.reportId);
    },
    database,
  );
}

// awaiting_confirmation -> running (confirmed), or -> cancelled with the
// reason (declined, not answered, or the user is no longer a member).
export async function answerConfirmation(
  database: DatabaseBinding,
  p: ReportParams,
  answer: { go: true } | { go: false; reason: string },
): Promise<string> {
  const { orgId } = p.tenant;
  return withTenant(
    orgId,
    async (db) => {
      if (answer.go) {
        await db.query(
          `update sales_reports set status = 'running', current_step = 'confirmed', updated_at = now()
           where org_id = $1 and report_id = $2 and status = 'awaiting_confirmation'`,
          [orgId, p.reportId],
        );
      } else {
        await db.query(
          `update sales_reports set status = 'cancelled', reason = $3, current_step = null, updated_at = now()
           where org_id = $1 and report_id = $2 and status = 'awaiting_confirmation'`,
          [orgId, p.reportId, answer.reason],
        );
      }
      return statusOf(db, orgId, p.reportId);
    },
    database,
  );
}

async function statusOf(db: Client, orgId: string, reportId: string): Promise<string> {
  const { rows } = await db.query<{ status: string }>("select status from sales_reports where org_id = $1 and report_id = $2", [
    orgId,
    reportId,
  ]);
  return rows[0]?.status ?? "missing";
}
