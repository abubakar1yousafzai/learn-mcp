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

import { useEffect, useRef, useState } from "react";
import {
  type ReportDetail,
  reportSizeToConfirmSchema,
  type ReportSizeToConfirm,
  reportStartedSchema,
  reportStatusResultSchema,
} from "../../../src/schemas/report-status";
import { canCallTools, tellModel } from "../shared/call-tool";
import { isOpenReport, Message, Panel, Pill, Report } from "../shared/components";
import { formatCount, formatMoney, monthLabel } from "../shared/format";
import { resultText, type ToolApp, useToolApp } from "../shared/use-tool-app";
import { mountWidget, waitingMessage } from "../shared/widget";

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

const periodLabel = (start?: string, end?: string) => (start && end ? `${monthLabel(start)} to ${monthLabel(end)}` : "");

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

  const waiting = waitingMessage(tool, problem, start !== null, {
    loading: "Starting the sales report…",
    cancelled: "The request was cancelled, so there is no report to show.",
  });
  if (waiting || !start) return waiting;
  if (start.kind === "unknown") return <Message>The report's status arrived in a shape this card doesn't know. The chat's text answer has it.</Message>;
  if (start.kind === "confirm") return <ConfirmFirst size={start.size} />;

  const period = report ? periodLabel(report.period_start, report.period_end) : start.kind === "follow" ? periodLabel(start.periodStart, start.periodEnd) : "";
  return <Report title="Sales report" subtitle={period} report={report} progressNote={<PollingNote polling={polling} />} />;
}

function PollingNote({ polling }: { polling: Polling }) {
  return (
    <>
      {polling.state === "cannot" && <p className="w-muted">This chat can't refresh the card. Ask in the chat how the report is going.</p>}
      {polling.state === "gave-up" && <p className="w-muted">Still going after five minutes. Ask in the chat for its status.</p>}
      {polling.error && (
        <p className="w-error" role="alert">
          {polling.error} Trying again…
        </p>
      )}
    </>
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
  const done = report !== null && !isOpenReport(report);
  const polls = useRef(0);
  // Only if the host can call tools for a widget; otherwise the chat follows it.
  const canCall = canCallTools(tool.app);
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
          if (!isOpenReport(parsed.data.report)) {
            setPolling({ state: "stopped", error: null });
            await tellModel(app, outcome(parsed.data.report));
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

// What the model is told when the report it started is ready, or why it isn't.
function outcome(report: ReportDetail): string {
  return report.totals !== null
    ? `The sales report ${report.run_id} is ready: ${report.totals.orders} orders, ${formatMoney(report.totals.revenue)} revenue.`
    : `The sales report ${report.run_id} ended as ${report.status}${report.error ? `: ${report.error}` : "."}`;
}

// The plain path (no Tasks): nothing has started; the model asks the user.
function ConfirmFirst({ size }: { size: ReportSizeToConfirm }) {
  return (
    <Panel title="Sales report" subtitle={periodLabel(size.period_start, size.period_end)} aside={<Pill>Needs your OK</Pill>}>
      <p>
        This report covers {size.months} months and about {formatCount(size.orders)} orders, so nothing has started yet. Say yes in
        the chat to build it.
      </p>
    </Panel>
  );
}

mountWidget(TaskStatus);
