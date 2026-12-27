import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant/names";

// What the purchase-order approval Workflow (src/approval/workflow.ts) is
// started with, and the one event the tools send it. One schema gives the
// type and the check the run does before it touches anything.

// The run for one order. The tenant envelope (company, user, request) comes
// from the verified token of the request that started the run, never from
// tool input. The run reads roles again when it acts: the envelope holds none.
export const approvalParamsSchema = z.strictObject({
  tenant: tenantEnvelopeSchema,
  po_number: z.number().int().positive(),
});
export type ApprovalParams = z.infer<typeof approvalParamsSchema>;

// The run id inside the company's Workflow instance id
// (org_<orgId>_run_po-<n>, src/tenant/names.ts). One run per order: starting
// it twice finds the first.
export const approvalRunId = (poNumber: number) => `po-${poNumber}`;

// The tools send this event whenever they change an order (a decision, a
// receipt, a cancellation). It carries no decision: the run reads the
// order's status from Neon, the source of truth, so an event can only make
// the run look again, never tell it what happened.
export const ORDER_CHANGED = "po-changed";
export const orderChangedPayloadSchema = z.strictObject({ requestId: z.string().min(1).max(100) });

// How long the run waits.
export const APPROVAL_LIMITS = {
  // For a manager's decision. After that the run ends; the order stays
  // submitted and still shows as waiting, and approving it later starts a
  // new run (src/approval/client.ts).
  decisionTimeout: "7 days",
  // How many decisions one run looks at. An approval withdrawn because the
  // approver lost the manager role sends the order back to waiting; this
  // stops a run from looping forever if that keeps happening.
  maxDecisionRounds: 3,
  // Once sent, the run looks at the order every po_reminder_days (the
  // company's setting, "late purchase orders are checked every N days") and
  // marks it overdue once its expected date has passed. This many looks at
  // most (60 x the default 3 days is about six months); then the run ends,
  // and an overdue order stays overdue and shown as late on the dashboard.
  maxDeliveryChecks: 60,
} as const;

// Who the audit log names when the run acts with no person behind it
// (marking an order overdue). A service identity, never a user's id.
export const APPROVAL_SERVICE_USER = "service:po-approval";
export const APPROVAL_CLIENT = "workflow:po-approval";

export type ApprovalOutcome =
  | { status: "sent"; po_number: number; ended: "received" | "cancelled" | "waited" }
  | { status: "ended"; po_number: number; reason: string };
