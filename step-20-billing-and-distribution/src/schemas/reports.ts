import { planCodeSchema } from "./plan";
import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant/names";
import { REPORT_PAGE_SIZE } from "./report-status";

// Sales reports (step 13): the Workflow's params, the order lines it reads,
// and the totals it saves to the sales_reports table (migration 0015).

export const REPORT_LIMITS = {
  // Order lines per page. A page is one step: small enough that parsing it
  // stays inside the Free plan's 10 ms of CPU per step, and its result far
  // below the 1 MiB a step may return (500 lines is about 50 KB).
  pageSize: REPORT_PAGE_SIZE,
  // At most 40 pages (20,000 lines) per report. More fails the report with a
  // reason rather than growing past the Workflow's step and state limits.
  maxPages: 40,
  // Products and customers kept in a saved report, best first.
  topProducts: 20,
  topCustomers: 20,
} as const;

const firstOfMonth = z.iso.date().refine((d) => d.endsWith("-01"), "must be the first day of a month");

// What generate_sales_report passes to the Workflow (prompt 4). Every value was
// made by the tool from the verified token, never from tool input: the
// envelope is the company, user and request, and the report id is new. The
// Workflow parses this before it uses it, and re-checks the user's
// membership in its first step.
export const reportParamsSchema = z.strictObject({
  tenant: tenantEnvelopeSchema,
  reportId: z.uuid(),
  periodStart: firstOfMonth,
  periodEnd: firstOfMonth,
  // Step 14: set when the run must ask the user to confirm its size before
  // it reads anything (a report over more than 12 months, started as an MCP
  // task). The tool counted these when it started the run.
  confirm: z.strictObject({ months: z.number().int().positive(), orders: z.number().int().nonnegative() }).optional(),
  // Step 20: the company's plan when the run was started, so the run can stop
  // if a cancellation leaves a smaller plan (src/billing/plan-check.ts,
  // planEndedSince). Absent on runs started before step 20.
  plan: planCodeSchema.optional(),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

// One line of one order, as a page step returns it. Money is in cents so
// adding up thousands of lines never drifts the way decimals would.
export type OrderLine = {
  orderId: number;
  productId: number;
  customerId: number;
  month: string; // "2026-03"
  productName: string;
  customerName: string;
  units: number;
  cents: number;
};

// What a page step returns: its lines, and where the next page starts
// (null when this was the last one).
export type OrderPage = {
  lines: OrderLine[];
  next: { orderId: number; productId: number } | null;
};

export const reportTotalsSchema = z.object({
  orders: z.number().int(),
  units: z.number().int(),
  revenueCents: z.number().int(),
  // Every month in the period, oldest first, including months with no sales.
  byMonth: z.array(
    z.object({ month: z.string(), orders: z.number().int(), units: z.number().int(), revenueCents: z.number().int() }),
  ),
  // Best sellers by revenue, at most REPORT_LIMITS.topProducts.
  byProduct: z.array(
    z.object({ productId: z.number().int(), name: z.string(), units: z.number().int(), revenueCents: z.number().int() }),
  ),
  // Best customers by revenue, at most REPORT_LIMITS.topCustomers.
  byCustomer: z.array(
    z.object({ customerId: z.number().int(), name: z.string(), orders: z.number().int(), revenueCents: z.number().int() }),
  ),
});
export type ReportTotals = z.infer<typeof reportTotalsSchema>;

// What a finished run returns as its output (instance.status().output).
export type ReportOutcome =
  | { status: "published"; reportId: string; approvedBy: string }
  | { status: "refused" | "failed" | "expired" | "cancelled"; reportId: string; reason: string };

// The approval (prompt 5). approve_report sends this event to a run; the
// run's wait-for-approval step waits for it.
export const REPORT_APPROVAL = {
  // Event types may use letters, digits, "-" and "_" only (no ".").
  eventType: "report-approved",
  // How long a saved report waits for an admin. A waiting run costs nothing
  // (no CPU, no concurrency slot), so this is about the report going stale,
  // not about cost: a week covers a weekend and a busy few days, and after
  // that the numbers should be built again anyway.
  timeout: "7 days",
} as const;

// The event's payload: who approved, and the request they did it in. Made
// by approve_report from the verified token, never from tool input. The run
// parses it before using it, and re-checks the approver's role itself.
export const approvalPayloadSchema = z.strictObject({
  approverUserId: z.string().min(1),
  requestId: z.string().min(1),
});
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

// What approve_report answers. The run publishes the report a moment later,
// after its own checks; get_report_status shows the result.
export const reportApprovalSchema = z.object({
  run_id: z.uuid(),
  status: z.enum(["approval_sent", "already_published"]),
});
export type ReportApproval = z.infer<typeof reportApprovalSchema>;

// ---- confirming a large report (step 14) -------------------------------------------

// A report over more than this many months asks the user first.
export const CONFIRM_ABOVE_MONTHS = 12;
// The longest report a user may ask for.
export const MAX_REPORT_MONTHS = 36;

// tasks/update sends this event to a run waiting for the user's answer; the
// run's wait-for-confirmation step waits for it.
export const REPORT_CONFIRMATION = {
  eventType: "report-confirmed",
  // Long enough to step away and come back, short enough that a run nobody
  // answers doesn't sit there for days. Then it is cancelled.
  timeout: "1 hour",
  // The key of the one input request the task shows (the extension wants a
  // key that is never reused for a different request in a task's life).
  inputKey: "confirm-report-size",
} as const;

// The event's payload: who answered, in which company and request, and
// what. Made by the tasks/update handler from the verified token, never
// from what the client sent, except `confirmed`. The run checks the company
// and user against its own params, and the user's membership in D1, before
// it acts on it.
export const confirmationPayloadSchema = z.strictObject({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  requestId: z.string().min(1),
  confirmed: z.boolean(),
});
export type ConfirmationPayload = z.infer<typeof confirmationPayloadSchema>;

// ---- the tools (prompt 4) --------------------------------------------------------

// The statuses and the tools' answers live in report-status.ts (no server
// imports, so the widgets can use them); everything else imports them from
// here as before.
export * from "./report-status";
