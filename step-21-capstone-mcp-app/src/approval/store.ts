import type { DatabaseBinding } from "../../db/databases";
import type { DbClient } from "../db/tenant";
import { withTenant } from "../db/tenant";
import type { PoStatus } from "../schemas/inventory";
import { APPROVAL_CLIENT, APPROVAL_SERVICE_USER } from "./params";

// The purchase_orders and audit_log writes the approval Workflow makes.
//
// The Workflow has no request, so it can't use forTenant. It passes the
// company from its checked params and the database placementOf named for
// that company, never a value it hasn't checked. withTenant still opens a
// transaction with the company set, so row-level security applies to every
// query here, and org_id in each query is the second guard.
//
// Every change names the status it starts from (`where status = ...`), so
// running it a second time, after a retry or a replay, changes nothing. And
// each change writes its audit row in the same transaction, so a change is
// never left without one.

export type OrderNow = {
  status: PoStatus;
  decided_by: string | null;
  expected_date: string | null;
  // Milliseconds from now to the end of the expected date (UTC), 0 if it has
  // passed. Worked out here, inside a step, so a replay gets the same number.
  ms_to_due: number;
} | null;

export async function readOrder(database: DatabaseBinding, orgId: string, poNumber: number): Promise<OrderNow> {
  return withTenant(
    orgId,
    async (db) => {
      const { rows } = await db.query<{ status: PoStatus; decided_by: string | null; expected_date: string | null; ms_to_due: string }>(
        `select status, decided_by, to_char(expected_date, 'YYYY-MM-DD') as expected_date,
                greatest(0, extract(epoch from ((expected_date + 1)::timestamp at time zone 'UTC' - now())) * 1000)::bigint::text as ms_to_due
           from purchase_orders where org_id = $1 and po_number = $2`,
        [orgId, poNumber],
      );
      const row = rows[0];
      return row ? { ...row, ms_to_due: row.expected_date === null ? 0 : Number(row.ms_to_due) } : null;
    },
    database,
  );
}

async function audit(db: DbClient, orgId: string, userId: string, tool: string, outcome: "ok" | "refused", requestId: string): Promise<void> {
  await db.query(
    `insert into audit_log (org_id, user_id, client_id, tool, outcome, duration_ms, request_id)
     values ($1, $2, $3, $4, $5, 0, $6)`,
    [orgId, userId, APPROVAL_CLIENT, tool, outcome, requestId],
  );
}

// Approved -> sent, acting for the manager who approved it (their role was
// read again just before this step). The audit row names them.
export async function markSent(database: DatabaseBinding, orgId: string, poNumber: number, approverId: string, requestId: string): Promise<boolean> {
  return withTenant(
    orgId,
    async (db) => {
      const updated = await db.query(
        "update purchase_orders set status = 'sent', updated_at = now() where org_id = $1 and po_number = $2 and status = 'approved' and decided_by = $3",
        [orgId, poNumber, approverId],
      );
      if (updated.rowCount !== 1) return false;
      await audit(db, orgId, approverId, "po_mark_sent", "ok", requestId);
      return true;
    },
    database,
  );
}

// The approver is no longer a manager (removed or demoted after approving):
// the approval doesn't count. The order goes back to waiting, with the
// reason where the person who made it can see it. Nothing was sent.
export async function withdrawApproval(
  database: DatabaseBinding,
  orgId: string,
  poNumber: number,
  approverId: string,
  reason: string,
  requestId: string,
): Promise<boolean> {
  return withTenant(
    orgId,
    async (db) => {
      const updated = await db.query(
        `update purchase_orders
            set status = 'submitted', decided_by = null, decided_at = null, decision_reason = $4, updated_at = now()
          where org_id = $1 and po_number = $2 and status = 'approved' and decided_by = $3`,
        [orgId, poNumber, approverId, reason],
      );
      if (updated.rowCount !== 1) return false;
      await audit(db, orgId, approverId, "po_approval_withdrawn", "refused", requestId);
      return true;
    },
    database,
  );
}

// Sent and past its expected date -> overdue. Nobody asked for this, so the
// audit row names the service identity, not a user.
export async function markOverdue(database: DatabaseBinding, orgId: string, poNumber: number, requestId: string): Promise<boolean> {
  return withTenant(
    orgId,
    async (db) => {
      const updated = await db.query(
        `update purchase_orders set status = 'overdue', updated_at = now()
          where org_id = $1 and po_number = $2 and status = 'sent' and expected_date < (now() at time zone 'UTC')::date`,
        [orgId, poNumber],
      );
      if (updated.rowCount !== 1) return false;
      await audit(db, orgId, APPROVAL_SERVICE_USER, "po_mark_overdue", "ok", requestId);
      return true;
    },
    database,
  );
}

// How often the company wants late orders checked, in days (company
// settings; 3 when none are saved, the column's default).
export async function reminderDays(database: DatabaseBinding, orgId: string): Promise<number> {
  return withTenant(
    orgId,
    async (db) => {
      const { rows } = await db.query<{ days: number }>("select po_reminder_days as days from company_settings where org_id = $1", [orgId]);
      return rows[0]?.days ?? 3;
    },
    database,
  );
}

// Records which run looks after the order, so an operator can find it.
export async function recordRun(database: DatabaseBinding, orgId: string, poNumber: number, workflowId: string): Promise<void> {
  await withTenant(
    orgId,
    (db) => db.query("update purchase_orders set workflow_id = $3 where org_id = $1 and po_number = $2", [orgId, poNumber, workflowId]),
    database,
  );
}
