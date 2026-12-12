import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant/names";

// Sales reports (step 13): the Workflow's params, the order lines it reads,
// and the totals it saves to the sales_reports table (migration 0015).

export const REPORT_LIMITS = {
  // Order lines per page. A page is one step: small enough that parsing it
  // stays inside the Free plan's 10 ms of CPU per step, and its result far
  // below the 1 MiB a step may return (500 lines is about 50 KB).
  pageSize: 500,
  // At most 40 pages (20,000 lines) per report. More fails the report with a
  // reason rather than growing past the Workflow's step and state limits.
  maxPages: 40,
  // Products and customers kept in a saved report, best first.
  topProducts: 20,
  topCustomers: 20,
} as const;

const firstOfMonth = z.iso.date().refine((d) => d.endsWith("-01"), "must be the first day of a month");

// What start_sales_report passes to the Workflow (prompt 4). Every value was
// made by the tool from the verified token, never from tool input: the
// envelope is the company, user and request, and the report id is new. The
// Workflow parses this before it uses it, and re-checks the user's
// membership in its first step.
export const reportParamsSchema = z.strictObject({
  tenant: tenantEnvelopeSchema,
  reportId: z.uuid(),
  periodStart: firstOfMonth,
  periodEnd: firstOfMonth,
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
  | { status: "refused" | "failed" | "expired"; reportId: string; reason: string };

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

// ---- the tools (prompt 4) --------------------------------------------------------

export const REPORT_STATUSES = ["running", "awaiting_approval", "published", "refused", "expired", "failed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

// How many of a user's latest runs get_report_status lists, and how many
// products and customers its answer shows (the full lists stay in Neon).
export const REPORT_STATUS_LIMITS = { recent: 5, top: 3 } as const;

// What start_sales_report answers at once.
export const reportStartedSchema = z.object({
  run_id: z.uuid(),
  status: z.literal("running"),
  period_start: z.string(), // "2025-12"
  period_end: z.string(), // "2026-11", the last month included
});
export type ReportStarted = z.infer<typeof reportStartedSchema>;

const moneyLine = z.object({ name: z.string(), revenue: z.number() });

export const reportSummarySchema = z.object({
  run_id: z.uuid(),
  status: z.enum(REPORT_STATUSES),
  // False while the run is still reading and adding up; true once it has
  // done its work (the report is saved and waits for approval, or it was
  // published, refused, expired or failed) or the run itself stopped.
  finished: z.boolean(),
  // The step the run is on, e.g. "read-orders-page-2"; null once it stopped.
  current_step: z.string().nullable(),
  period_start: z.string(),
  period_end: z.string(),
  // Why it was refused, expired or failed, or the run's own error.
  error: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

export const reportDetailSchema = reportSummarySchema.extend({
  // Only once the report is saved.
  summary: z.string().nullable(),
  totals: z
    .object({
      orders: z.number().int(),
      units: z.number().int(),
      revenue: z.number(),
      best_month: z.object({ month: z.string(), revenue: z.number() }).nullable(),
      top_products: z.array(moneyLine),
      top_customers: z.array(moneyLine),
    })
    .nullable(),
});
export type ReportDetail = z.infer<typeof reportDetailSchema>;

export const reportStatusResultSchema = z.object({
  // The run asked for, or null when listing.
  report: reportDetailSchema.nullable(),
  // The user's latest runs, newest first, when no run_id was given.
  recent: z.array(reportSummarySchema),
});
export type ReportStatusResult = z.infer<typeof reportStatusResultSchema>;
