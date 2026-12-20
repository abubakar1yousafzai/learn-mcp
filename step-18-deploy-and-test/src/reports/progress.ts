import { REPORT_PAGE_SIZE, type ReportSummary } from "../schemas/report-status";

// A report's size and progress in words, from what get_report_status
// answers. Pure, and importing nothing from the server, so the TaskStatus
// widget shows exactly what tasks/get and get_report_status say.

// "This report covers 24 months and about 260 orders." For the confirmation
// form and the status text.
export function sizeOf(s: ReportSummary): string {
  const [fromYear, fromMonth] = s.period_start.split("-").map(Number) as [number, number];
  const [toYear, toMonth] = s.period_end.split("-").map(Number) as [number, number];
  const months = (toYear - fromYear) * 12 + (toMonth - fromMonth) + 1;
  const orders = s.expected_orders === null ? "" : ` and about ${s.expected_orders} orders`;
  return `This report covers ${months} months (${s.period_start} to ${s.period_end})${orders}.`;
}

// "Reading orders: page 3 of 6." from the step the run is on and the order
// lines counted when it started; null when there is no page to show yet.
export function progressOf(s: ReportSummary): string | null {
  const progress = pageProgress(s);
  if (!progress) return null;
  return progress.pages === null ? `Reading orders: page ${progress.page}.` : `Reading orders: page ${progress.page} of ${progress.pages}.`;
}

// The same as numbers, for a progress bar: the page the run is reading and
// how many pages the period has (null when the lines weren't counted).
export function pageProgress(s: ReportSummary): { page: number; pages: number | null } | null {
  const match = /^read-orders-page-(\d+)$/.exec(s.current_step ?? "");
  if (!match) return null;
  const pages = s.expected_lines === null ? null : Math.max(1, Math.ceil(s.expected_lines / REPORT_PAGE_SIZE));
  const page = Number(match[1]);
  return { page: pages === null ? page : Math.min(page, pages), pages };
}
