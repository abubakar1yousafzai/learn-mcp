import { z } from "zod";

// What a sales report run looks like from outside (steps 13 and 14): its
// statuses, and the answers get_report_status and generate_sales_report give.
// Kept apart from src/schemas/reports.ts, and importing nothing but zod, so
// the TaskStatus widget can use the same schemas in the browser without
// pulling in the server's tenant, auth or database code.

// Order lines per page the Workflow reads (REPORT_LIMITS.pageSize), here so
// progress by page can be worked out in the widget too.
export const REPORT_PAGE_SIZE = 500;

export const REPORT_STATUSES = [
  "running",
  "awaiting_confirmation", // step 14
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled", // step 14
] as const;
// Still going: the run hasn't done its work yet.
export const OPEN_REPORT_STATUSES: readonly ReportStatus[] = ["running", "awaiting_confirmation"];
export type ReportStatus = (typeof REPORT_STATUSES)[number];

// How many of a user's latest runs get_report_status lists, and how many
// products and customers its answer shows (the full lists stay in Neon).
export const REPORT_STATUS_LIMITS = { recent: 5, top: 3 } as const;

// What generate_sales_report answers at once to a client without Tasks.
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
  // False while the run is still going (reading, adding up, or waiting for
  // the user to confirm a large report); true once it has done its work
  // (the report is saved and waits for approval, or it was published,
  // refused, expired, failed or cancelled) or the run itself stopped.
  finished: z.boolean(),
  // The step the run is on, e.g. "read-orders-page-2"; null once it stopped.
  current_step: z.string().nullable(),
  period_start: z.string(),
  period_end: z.string(),
  // Why it was refused, expired or failed, or the run's own error.
  error: z.string().nullable(),
  // Step 14: counted when the report started (null for older reports). The
  // order lines give progress by page; the orders are the size a large
  // report asks the user to confirm.
  expected_lines: z.number().int().nullable(),
  expected_orders: z.number().int().nullable(),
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

// What generate_sales_report answers, without Tasks, for a report over 12
// months that the user hasn't confirmed yet: its size, and nothing started.
export const reportSizeToConfirmSchema = z.object({
  needs_confirmation: z.literal(true),
  months: z.number().int(),
  orders: z.number().int(),
  period_start: z.string(),
  period_end: z.string(),
});
export type ReportSizeToConfirm = z.infer<typeof reportSizeToConfirmSchema>;
