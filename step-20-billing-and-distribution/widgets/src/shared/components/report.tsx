// Report: one sales report, first as progress while the server builds it,
// then as its headline numbers, summary and top products and customers.
// Following the report (polling) is the widget's job; this only draws it.

import type { ReactNode } from "react";
import { pageProgress, progressOf, sizeOf } from "../../../../src/reports/progress";
import { OPEN_REPORT_STATUSES, type ReportDetail, type ReportSummary } from "../../../../src/schemas/report-status";
import { formatCount, formatMoney, monthLabel } from "../format";
import { Bars } from "./chart";
import { KpiTiles } from "./kpi-card";
import { Panel, type PanelProps, Pill } from "./panel";

type Status = { label: string; tone?: "good" | "bad" };

const STATUS: Record<ReportSummary["status"], Status> = {
  running: { label: "Building" },
  awaiting_confirmation: { label: "Needs your OK" },
  awaiting_approval: { label: "Ready · awaiting approval", tone: "good" },
  published: { label: "Published", tone: "good" },
  refused: { label: "Refused", tone: "bad" },
  expired: { label: "Expired", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
  cancelled: { label: "Cancelled" },
};

/** Still being built (or waiting for the user), so worth asking about again. */
export const isOpenReport = (report: ReportSummary) => OPEN_REPORT_STATUSES.includes(report.status) && !report.finished;

/** A report's status in words. */
export function reportStatus(report: ReportSummary | null): Status {
  if (!report) return { label: "Starting" };
  // The run ended without finishing its work.
  if (OPEN_REPORT_STATUSES.includes(report.status) && report.finished) return { label: "Stopped", tone: "bad" };
  return STATUS[report.status];
}

export function Report({
  report,
  progressNote,
  ...panel
}: Omit<PanelProps, "aside"> & {
  /** Null while the first status is on its way. */
  report: ReportDetail | null;
  /** Under the progress bar: why the card can't refresh, or an error. */
  progressNote?: ReactNode;
}) {
  const status = reportStatus(report);
  return (
    <Panel {...panel} aside={<Pill tone={status.tone}>{status.label}</Pill>}>
      {!report || isOpenReport(report) ? (
        <>
          <Progress report={report} />
          {progressNote}
        </>
      ) : (
        <Finished report={report} />
      )}
    </Panel>
  );
}

function Progress({ report }: { report: ReportDetail | null }) {
  const waiting = report?.status === "awaiting_confirmation";
  const pages = report ? pageProgress(report) : null;
  const percent = pages?.pages ? Math.round((pages.page / pages.pages) * 100) : null;
  const text =
    waiting && report
      ? `${sizeOf(report)} Answer the confirmation form in the chat to build it, or cancel it there.`
      : ((report && progressOf(report)) ?? "Starting: counting this period's orders.");
  return (
    <>
      {!waiting && (
        <div
          className={`w-progress${percent === null ? " is-indeterminate" : ""}`}
          role="progressbar"
          aria-label="Report progress"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(percent !== null && { "aria-valuenow": percent })}
        >
          <div className="w-progress-fill" style={percent === null ? undefined : { width: `${Math.max(4, percent)}%` }} />
        </div>
      )}
      <p className="w-muted" role="status">
        {text}
      </p>
    </>
  );
}

function Finished({ report }: { report: ReportDetail }) {
  const totals = report.totals;
  if (!totals) {
    // Refused, expired, failed, cancelled or stopped: the reason is the news.
    const isCancelled = report.status === "cancelled";
    return (
      <p className={isCancelled ? "w-muted" : "w-error"} role={isCancelled ? "status" : "alert"}>
        {report.error ?? "The report was not built."}
      </p>
    );
  }
  return (
    <>
      <KpiTiles
        items={[
          { label: "Revenue", value: formatMoney(totals.revenue) },
          { label: "Orders", value: formatCount(totals.orders) },
          { label: "Units", value: formatCount(totals.units) },
          ...(totals.best_month
            ? [{ label: `Best month · ${monthLabel(totals.best_month.month)}`, value: formatMoney(totals.best_month.revenue) }]
            : []),
        ]}
      />
      {report.summary && <p>{report.summary}</p>}
      <div className="w-columns">
        <Ranking title="Top products" rows={totals.top_products} />
        <Ranking title="Top customers" rows={totals.top_customers} />
      </div>
      {report.error && (
        <p className="w-error" role="alert">
          {report.error}
        </p>
      )}
      {report.status === "published" && <p className="w-muted w-note">Approved and published.</p>}
      {report.status === "awaiting_approval" && (
        <p className="w-muted w-note">Not published yet: a company admin other than the person who started it approves it.</p>
      )}
    </>
  );
}

function Ranking({ title, rows }: { title: string; rows: { name: string; revenue: number }[] }) {
  if (rows.length === 0) return null;
  return (
    <div>
      <h3 className="w-subtitle">{title}</h3>
      <Bars compact label={title} points={rows.map((row) => ({ key: row.name, label: row.name, revenue: row.revenue }))} />
    </div>
  );
}
