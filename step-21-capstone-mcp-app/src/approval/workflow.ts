import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { type DatabaseBinding, isDatabaseBinding } from "../../db/databases";
import { placementOf } from "../db/router";
import { resolveEnvelope } from "../tenant/context";
import { APPROVAL_LIMITS, type ApprovalOutcome, type ApprovalParams, approvalParamsSchema, ORDER_CHANGED } from "./params";
import { markOverdue, markSent, type OrderNow, readOrder, recordRun, reminderDays, withdrawApproval } from "./store";

// The purchase-order approval Workflow (the Workflows extra in NOTES.md).
// One run per order, started by create_purchase_order (src/approval/client.ts).
//
// Why a Workflow: an order waits days for a manager, then days more for the
// delivery, and nobody should have to remember to check it. A run waits for
// exactly what it needs (the tools' "po-changed" event, or a time), uses no
// CPU while it waits, survives redeploys, retries each step on its own, and
// is the one place that marks an order sent or overdue.
//
// Who decides what:
//   - The decision tools (approve, reject, cancel) change the order's status
//     in the request, where the manager's role was just read from the
//     database, and the user typed the confirmation. Then they send the run
//     "po-changed".
//   - The run never trusts the event: it reads the order from Neon. An
//     approved order is marked sent only if the manager who approved it is
//     still a manager of the company at that moment (authority at run time).
//     If they were removed or demoted in between, the approval is withdrawn
//     and the order waits for a manager again.
//   - Marking an order overdue has no person behind it, so the audit log
//     names the run's service identity.
//
// Replay rules (as in step 20's report Workflow): step names are fixed
// strings or built from a counter, never a date; every database read or
// write is inside a step; each step is safe to run twice (see "Idempotent").
//
// Steps:
//   find-database            Neon: which database holds the company (router)
//   record-run               Neon: the order's workflow_id
//   read-order-N             Neon: the order's status now
//   wait-for-decision-N      waitForEvent po-changed, up to 7 days
//   read-after-decision-N    Neon: the status after the event
//   send-or-withdraw-N       D1 + Neon: approver still a manager? sent : back to submitted
//   read-reminder-days       Neon: the company's po_reminder_days
//   read-delivery-N          Neon: the status now
//   mark-overdue-N           Neon: sent and past its date -> overdue, audit as the service
//   wait-for-delivery-N      waitForEvent po-changed, up to po_reminder_days

const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

const DAY_MS = 24 * 60 * 60 * 1000;

const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }));

const FINISHED = new Set(["received", "rejected", "cancelled"]);

export class PurchaseOrderApproval extends WorkflowEntrypoint<Env, ApprovalParams> {
  async run(event: WorkflowEvent<ApprovalParams>, step: WorkflowStep): Promise<ApprovalOutcome> {
    // Made by the tools from the verified token; parsed anyway, so a run
    // started any other way stops here, before it touches anything.
    const p = approvalParamsSchema.parse(event.payload);
    const { orgId, requestId } = p.tenant;
    const po = p.po_number;
    const ids = { orgId, userId: p.tenant.userId, requestId, po_number: po };

    // Idempotent: both only read, or write the same id again.
    const found = await step.do("find-database", DB_STEP, async () => (await placementOf(orgId)).database);
    if (!isDatabaseBinding(found)) throw new Error(`Unknown database ${String(found)}`);
    const database: DatabaseBinding = found;
    await step.do("record-run", DB_STEP, () => recordRun(database, orgId, po, event.instanceId));

    const read = (name: string) => step.do(name, DB_STEP, () => readOrder(database, orgId, po));
    const ended = (reason: string): ApprovalOutcome => {
      log("po_approval_ended", { ...ids, reason });
      return { status: "ended", po_number: po, reason };
    };

    // ---- 1. The decision ------------------------------------------------------
    let order: OrderNow = null;
    for (let round = 1; ; round++) {
      if (round > APPROVAL_LIMITS.maxDecisionRounds) {
        return ended(`Stopped after ${APPROVAL_LIMITS.maxDecisionRounds} decisions; the order waits for a manager, and approving it starts a new run.`);
      }
      order = await read(`read-order-${round}`);
      if (order?.status === "submitted") {
        // While it waits nothing runs and nothing is held. An event sent
        // before the wait began is kept for it. A wait is never retried.
        try {
          await step.waitForEvent(`wait-for-decision-${round}`, { type: ORDER_CHANGED, timeout: APPROVAL_LIMITS.decisionTimeout });
        } catch {
          return ended(`No manager decided within ${APPROVAL_LIMITS.decisionTimeout}. The order still waits; approving it starts a new run.`);
        }
        order = await read(`read-after-decision-${round}`);
      }
      if (!order) return ended("The order no longer exists.");
      if (FINISHED.has(order.status)) return ended(`The order was ${order.status}.`);
      if (order.status === "sent" || order.status === "overdue") break; // an earlier run (or replay) sent it
      if (order.status !== "approved") continue; // still submitted: the event was about something else

      // Authority right before the write, read from D1 now: the manager who
      // approved must still be a manager of this company.
      // Idempotent: the check only reads, and each write names the status and
      // approver it starts from, so a second run changes nothing.
      const approver = order.decided_by!;
      const outcome = await step.do(`send-or-withdraw-${round}`, DB_STEP, async () => {
        const now = await resolveEnvelope({ orgId, userId: approver, requestId });
        if (now?.role === "manager") {
          await markSent(database, orgId, po, approver, requestId);
          log("po_sent", { ...ids, approverUserId: approver });
          return "sent" as const;
        }
        const reason = now
          ? "Approval withdrawn: the person who approved this order is no longer a manager. A manager must approve it again."
          : "Approval withdrawn: the person who approved this order is no longer a member of the company. A manager must approve it again.";
        await withdrawApproval(database, orgId, po, approver, reason, requestId);
        log("po_approval_withdrawn", { ...ids, approverUserId: approver, reason: now ? "demoted" : "removed" });
        return "withdrawn" as const;
      });
      if (outcome === "sent") break;
    }

    // ---- 2. The delivery ------------------------------------------------------
    // Look at the order every po_reminder_days, or sooner when a tool says it
    // changed (a receipt or a cancellation ends the run at once). Once its
    // expected date has passed it is marked overdue, which puts it on the
    // dashboard's late list: the reminder people see in the app.
    const days = await step.do("read-reminder-days", DB_STEP, () => reminderDays(database, orgId));
    for (let check = 1; check <= APPROVAL_LIMITS.maxDeliveryChecks; check++) {
      order = await read(`read-delivery-${check}`);
      if (!order) return ended("The order no longer exists.");
      if (order.status === "received" || order.status === "cancelled") {
        log("po_approval_ended", { ...ids, reason: order.status });
        return { status: "sent", po_number: po, ended: order.status };
      }
      if (order.status === "sent" && order.ms_to_due === 0) {
        // Idempotent: only a sent order past its date becomes overdue.
        const marked = await step.do(`mark-overdue-${check}`, DB_STEP, () => markOverdue(database, orgId, po, requestId));
        if (marked) log("po_overdue", ids);
      }
      try {
        await step.waitForEvent(`wait-for-delivery-${check}`, { type: ORDER_CHANGED, timeout: days * DAY_MS });
      } catch {
        // Time for the next look.
      }
    }
    return { status: "sent", po_number: po, ended: "waited" };
  }
}
