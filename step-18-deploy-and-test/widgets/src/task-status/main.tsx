// TaskStatus: the screen for generate_sales_report (step 14). It shows the
// report's progress while it is built, and then the finished report.
//
// How it follows the report: a widget can call this server's tools through
// the host (app.callServerTool), but not the Tasks methods. So whatever the
// host hands it first (the run_id answer, a task's id, or the finished
// report), it then polls get_report_status with that one id every couple of
// seconds until the report is done. The task id IS the run id, so both work.
// Each call goes through the host with the user's own connection, so the
// server scopes it to the user's company and their own reports, exactly as
// for the model's call.
//
// Untrusted text (product and customer names, the summary) is rendered by
// React as text, never as HTML.

import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { pageProgress, progressOf, sizeOf } from "../../../src/reports/progress";
import {
  OPEN_REPORT_STATUSES,
  type ReportDetail,
  reportSizeToConfirmSchema,
  type ReportSizeToConfirm,
  reportStartedSchema,
  reportStatusResultSchema,
} from "../../../src/schemas/report-status";
import { formatCount, formatMoney } from "../shared/format";
import "../shared/theme.css";
import { resultText, type ToolApp, useToolApp } from "../shared/use-tool-app";
import "./styles.css";

// How often to ask, and for how long: a report takes seconds to a minute;
// after five minutes the chat can take over.
const POLL_MS = 2000;
const MAX_POLLS = 150;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What the first result tells us: the report itself, its id to follow, or a
// size the user must confirm first (the plain two-call path).
type Start =
  | { kind: "report"; report: ReportDetail }
  | { kind: "follow"; runId: string; periodStart?: string; periodEnd?: string }
  | { kind: "confirm"; size: ReportSizeToConfirm }
  | { kind: "unknown" };

function readStart(result: { structuredContent?: unknown } & Record<string, unknown>): Start {
  const report = reportStatusResultSchema.safeParse(result.structuredContent);
  if (report.success && report.data.report) return { kind: "report", report: report.data.report };
  const started = reportStartedSchema.safeParse(result.structuredContent);
  if (started.success) {
    return { kind: "follow", runId: started.data.run_id, periodStart: started.data.period_start, periodEnd: started.data.period_end };
  }
  const confirm = reportSizeToConfirmSchema.safeParse(result.structuredContent);
  if (confirm.success) return { kind: "confirm", size: confirm.data };
  // A host that hands the widget the task handle itself.
  if (typeof result.taskId === "string" && UUID.test(result.taskId)) return { kind: "follow", runId: result.taskId };
  return { kind: "unknown" };
}

// "2026-03" -> "Mar 2026", in the browser's language.
function monthLabel(value: string): string {
  const [year, month] = value.split("-").map(Number);
  if (!year || !month) return value;
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" });
}

const periodLabel = (start?: string, end?: string) => (start && end ? `${monthLabel(start)} to ${monthLabel(end)}` : "");

const isOpen = (report: ReportDetail) => OPEN_REPORT_STATUSES.includes(report.status) && !report.finished;

function TaskStatus() {
  const tool = useToolApp("stockroom-task-status");
  const { result } = tool;
  const [start, setStart] = useState<Start | null>(null);
  const [report, setReport] = useState<ReportDetail | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) {
      setProblem(resultText(result) || "The report could not be started.");
      return;
    }
    const first = readStart(result as unknown as Record<string, unknown>);
    setProblem(null);
    setStart(first);
    setReport(first.kind === "report" ? first.report : null);
  }, [result]);

  const runId = start?.kind === "follow" ? start.runId : start?.kind === "report" ? start.report.run_id : null;
  const polling = usePolling(tool, runId, report, setReport);

  if (tool.error) return <Message kind="error">Couldn't connect to the chat: {tool.error.message}</Message>;
  if (tool.cancelled) return <Message>The request was cancelled, so there is no report to show.</Message>;
  if (problem) return <Message kind="error">{problem}</Message>;
  if (!start) return <Message>Starting the sales report…</Message>;
  if (start.kind === "unknown") return <Message>The report's status arrived in a shape this card doesn't know. The chat's text answer has it.</Message>;
  if (start.kind === "confirm") return <ConfirmFirst size={start.size} />;

  const period = report ? periodLabel(report.period_start, report.period_end) : start.kind === "follow" ? periodLabel(start.periodStart, start.periodEnd) : "";
  return (
    <section className="w-card" aria-label="Sales report">
      <header className="report-head">
        <div>
          <strong>Sales report</strong>
          {period && <span className="w-muted">{period}</span>}
        </div>
        <StatusPill report={report} />
      </header>
      {!report || isOpen(report) ? <Progress report={report} polling={polling} /> : <Finished report={report} />}
    </section>
  );
}

type Polling = { state: "polling" | "stopped" | "gave-up" | "cannot"; error: string | null };

// Asks get_report_status for the run until it is done, one call at a time.
function usePolling(
  tool: ToolApp,
  runId: string | null,
  report: ReportDetail | null,
  onReport: (report: ReportDetail) => void,
): Polling {
  const [polling, setPolling] = useState<Polling>({ state: "polling", error: null });
  const done = report !== null && !isOpen(report);
  const polls = useRef(0);
  // Only if the host can call tools for a widget; otherwise the chat follows it.
  const canCall = Boolean(tool.app?.getHostCapabilities()?.serverTools);
  const app = tool.app;

  useEffect(() => {
    if (!runId || done) return;
    if (!app || !canCall) {
      setPolling({ state: "cannot", error: null });
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const ask = async () => {
      if (stopped) return;
      if (polls.current >= MAX_POLLS) {
        setPolling({ state: "gave-up", error: null });
        return;
      }
      polls.current += 1;
      try {
        const response = await app.callServerTool({ name: "get_report_status", arguments: { run_id: runId } });
        if (stopped) return;
        const parsed = reportStatusResultSchema.safeParse(response.structuredContent);
        if (response.isError || !parsed.success || !parsed.data.report) {
          setPolling({ state: "polling", error: resultText(response) || "The report's status could not be read just now." });
        } else {
          setPolling({ state: "polling", error: null });
          onReport(parsed.data.report);
          if (!isOpen(parsed.data.report)) {
            setPolling({ state: "stopped", error: null });
            await tellModel(app, parsed.data.report);
            return;
          }
        }
      } catch (failure) {
        if (stopped) return;
        setPolling({ state: "polling", error: failure instanceof Error ? failure.message : "The report's status could not be read just now." });
      }
      timer = setTimeout(ask, POLL_MS);
    };

    void ask();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // onReport is a state setter: stable for the widget's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app, canCall, runId, done]);

  return polling;
}

// Lets the model know the report it started is ready (or why not), without a
// chat message. A nice-to-have: the card already shows it.
async function tellModel(app: NonNullable<ToolApp["app"]>, report: ReportDetail): Promise<void> {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  const text =
    report.totals !== null
      ? `The sales report ${report.run_id} is ready: ${report.totals.orders} orders, ${formatMoney(report.totals.revenue)} revenue.`
      : `The sales report ${report.run_id} ended as ${report.status}${report.error ? `: ${report.error}` : "."}`;
  await app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => undefined);
}

const STATUS: Record<ReportDetail["status"], { label: string; tone?: "good" | "bad" }> = {
  running: { label: "Building" },
  awaiting_confirmation: { label: "Needs your OK" },
  awaiting_approval: { label: "Ready · awaiting approval", tone: "good" },
  published: { label: "Published", tone: "good" },
  refused: { label: "Refused", tone: "bad" },
  expired: { label: "Expired", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
  cancelled: { label: "Cancelled" },
};

function StatusPill({ report }: { report: ReportDetail | null }) {
  if (!report) return <span className="pill">Starting</span>;
  const stopped = OPEN_REPORT_STATUSES.includes(report.status) && report.finished;
  const status = stopped ? { label: "Stopped", tone: "bad" as const } : STATUS[report.status];
  return <span className={`pill${status.tone ? ` is-${status.tone}` : ""}`}>{status.label}</span>;
}

function Progress({ report, polling }: { report: ReportDetail | null; polling: Polling }) {
  const waiting = report?.status === "awaiting_confirmation";
  const pages = report ? pageProgress(report) : null;
  const percent = pages?.pages ? Math.round((pages.page / pages.pages) * 100) : null;
  const text = waiting && report
    ? `${sizeOf(report)} Answer the confirmation form in the chat to build it, or cancel it there.`
    : (report && progressOf(report)) ?? "Starting: counting this period's orders.";

  return (
    <div>
      {!waiting && (
        <div
          className={`progress${percent === null ? " is-indeterminate" : ""}`}
          role="progressbar"
          aria-label="Report progress"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(percent !== null && { "aria-valuenow": percent })}
        >
          <div className="progress-fill" style={percent === null ? undefined : { width: `${Math.max(4, percent)}%` }} />
        </div>
      )}
      <p className="w-muted" role="status">
        {text}
      </p>
      {polling.state === "cannot" && <p className="w-muted">This chat can't refresh the card. Ask in the chat how the report is going.</p>}
      {polling.state === "gave-up" && <p className="w-muted">Still going after five minutes. Ask in the chat for its status.</p>}
      {polling.error && (
        <p className="w-error" role="alert">
          {polling.error} Trying again…
        </p>
      )}
    </div>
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
    <div>
      <div className="kpis">
        <Kpi label="Revenue" value={formatMoney(totals.revenue)} />
        <Kpi label="Orders" value={formatCount(totals.orders)} />
        <Kpi label="Units" value={formatCount(totals.units)} />
        {totals.best_month && <Kpi label={`Best month · ${monthLabel(totals.best_month.month)}`} value={formatMoney(totals.best_month.revenue)} />}
      </div>
      {report.summary && <p className="report-summary">{report.summary}</p>}
      <div className="rankings">
        <Ranking title="Top products" rows={totals.top_products} />
        <Ranking title="Top customers" rows={totals.top_customers} />
      </div>
      {report.error && (
        <p className="w-error" role="alert">
          {report.error}
        </p>
      )}
      <p className="w-muted report-foot">
        {report.status === "published"
          ? "Approved and published."
          : report.status === "awaiting_approval"
            ? "Not published yet: a company admin other than the person who started it approves it."
            : ""}
      </p>
    </div>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
    </div>
  );
}

function Ranking({ title, rows }: { title: string; rows: { name: string; revenue: number }[] }) {
  if (rows.length === 0) return null;
  const max = Math.max(...rows.map((row) => row.revenue));
  return (
    <div>
      <h3>{title}</h3>
      <ol>
        {rows.map((row) => (
          <li key={row.name} className="rank-row" aria-label={`${row.name}: ${formatMoney(row.revenue)}`}>
            <span className="rank-name" title={row.name}>
              {row.name}
            </span>
            <span className="rank-value">{formatMoney(row.revenue)}</span>
            <span className="rank-track" aria-hidden="true">
              <span className="rank-bar" style={{ width: `${max > 0 ? (row.revenue / max) * 100 : 0}%` }} />
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

// The plain path (no Tasks): nothing has started; the model asks the user.
function ConfirmFirst({ size }: { size: ReportSizeToConfirm }) {
  return (
    <section className="w-card" aria-label="Sales report">
      <header className="report-head">
        <div>
          <strong>Sales report</strong>
          <span className="w-muted">{periodLabel(size.period_start, size.period_end)}</span>
        </div>
        <span className="pill">Needs your OK</span>
      </header>
      <p>
        This report covers {size.months} months and about {formatCount(size.orders)} orders, so nothing has started yet. Say yes in
        the chat to build it.
      </p>
    </section>
  );
}

function Message({ kind, children }: { kind?: "error"; children: React.ReactNode }) {
  return (
    <p className={`w-card ${kind === "error" ? "w-error" : "w-muted"}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("index.html needs a #root element.");
createRoot(root).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
