import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { type DatabaseBinding, isDatabaseBinding } from "../../db/databases";
import { placementOf } from "../db/router";
import {
  type ApprovalPayload,
  approvalPayloadSchema,
  confirmationPayloadSchema,
  REPORT_CONFIRMATION,
  type OrderLine,
  REPORT_APPROVAL,
  REPORT_LIMITS,
  type ReportOutcome,
  type ReportParams,
  reportParamsSchema,
} from "../schemas/reports";
import { planEndedReason, planEndedSince } from "../billing/plan-check";
import { resolveEnvelope } from "../tenant/context";
import { answerConfirmation, askConfirmation, finishReport, readOrdersPage, saveReport, startReport, stopReport } from "./store";
import { computeTotals, summarize } from "./totals";

// generate_sales_report (step 13): a year of a company's sales, built as a
// Cloudflare Workflow in named steps.
//
// Why a Workflow and not one tool call: reading a year of orders and adding
// them up can take longer than a tool call should, and a failure half way
// would mean starting again. Here every finished step's result is saved by
// Cloudflare. If a step fails it is retried on its own; if the Worker is
// restarted or redeployed, run() starts again from the top, but each step
// that already finished returns its saved result instead of running again.
//
// That replay is why the rules below matter:
//   - Step names are the cache key, so they are fixed strings (or built from
//     the page number, itself from earlier step results), never a date or a
//     random value.
//   - Everything that reads or writes the database happens inside a step.
//     Code between steps can run more than once, so it only decides what to
//     do next from params and earlier step results.
//   - Each step is safe to run twice (see "Why it is idempotent" on each).
//     A step can run twice when its work landed but its answer was lost, for
//     example the database committed and then the connection dropped.
//   - One step talks to one service: D1 (membership) and Neon (the report)
//     are separate steps, so a retry repeats only the part that failed.
//
// Steps:
//   check-starter          D1: is the starter still a member of the company?
//   refuse-report          (only if not) Neon: record the refusal, stop
//   check-plan             Neon (step 20): is the company still on the plan
//                          the run was started on? If not, refuse-report
//   open-report            Neon: the report row, status running
//   (step 14, only for a report over more than 12 months started as a task)
//   ask-confirmation       Neon: status awaiting_confirmation (input_required)
//   wait-for-confirmation  waitForEvent: the user's answer, up to 1 hour
//   check-confirmation     D1: the answer is the starter's, and the starter
//                          is still a member, at the moment it is used
//   answer-confirmation    Neon: running again, or cancelled with the reason
//   read-orders-page-1..N  Neon: a page of the period's order lines each
//   compute-totals         no I/O: totals by month, product and customer
//   save-report            Neon: totals and summary, status awaiting_approval
//   wait-for-approval      waitForEvent: an admin's approval, up to 7 days
//   expire-report          (only on timeout) Neon: status expired, stop
//   check-approval         D1: approver still an admin (not the starter),
//                          starter still a member
//   publish-report         Neon: published, or refused with the reason

// Database steps: a blip in Neon, Hyperdrive or D1 usually passes in
// seconds, so retry 5 times, waiting 10 s, 20 s, 40 s... (the docs' default,
// written out so it is visible). Each try may take at most a minute.
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

// compute-totals touches nothing outside: a retry can only help if the
// runtime itself failed, so two tries are plenty.
const PURE_STEP: WorkflowStepConfig = {
  retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
};

const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }));

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<ReportOutcome> {
    // The params were made by generate_sales_report from the verified token.
    // Parsed anyway: a run started any other way with the wrong shape fails
    // here, before it touches anything. (Deterministic, so safe outside a step.)
    const p = reportParamsSchema.parse(event.payload);
    const ids = { reportId: p.reportId, orgId: p.tenant.orgId, userId: p.tenant.userId, requestId: p.tenant.requestId };

    // 1. Authority at run time: the starter's membership NOW, read from D1,
    // never trusted from the moment the run was asked for. The run may have
    // waited in a queue, and the user may have been removed since. Also finds
    // which database holds this company's data (the tenant router).
    // Why it is idempotent: it only reads. A retry reads again.
    const starter = await step.do("check-starter", DB_STEP, async () => {
      const tenant = await resolveEnvelope(p.tenant); // throws if D1 is down: retried
      if (tenant) return { member: true, database: tenant.database };
      // Not a member: still find the company's database, to record why.
      const { database } = await placementOf(p.tenant.orgId);
      return { member: false, database };
    });
    // A step's result comes back as plain data; check it is still one of ours.
    if (!isDatabaseBinding(starter.database)) throw new Error(`Unknown database ${starter.database}`);
    const database = starter.database;

    if (!starter.member) {
      const reason = "Stopped: the person who started this report is no longer a member of the company.";
      // Why it is idempotent: it writes "refused" only over "running" (or
      // makes the row), so a second run finds it refused and changes nothing.
      await step.do("refuse-report", DB_STEP, async () => {
        await stopReport(database, p, "refused", reason);
        log("report_refused", { ...ids, reason: "not_a_member" });
      });
      return { status: "refused", reportId: p.reportId, reason };
    }

    // 1b. Step 20, the same rule for the plan: a subscription cancelled while
    // the run waited means it is not built on a plan the company no longer
    // has. Read from Neon, never the cache.
    // Why it is idempotent: it only reads; refusing writes only over "running".
    const planNow = await step.do("check-plan", DB_STEP, () => planEndedSince(p.tenant.orgId, p.plan));
    if (planNow !== null && p.plan !== undefined) {
      const reason = planEndedReason(p.plan, planNow, "report");
      await step.do("refuse-report-plan", DB_STEP, async () => {
        await stopReport(database, p, "refused", reason);
        log("report_refused", { ...ids, reason: "plan_ended", startedOn: p.plan, planNow });
      });
      return { status: "refused", reportId: p.reportId, reason };
    }

    // 2. The report row. Why it is idempotent: insert-or-update on the
    // report's key (org_id, report_id), and the update only touches a report
    // that is still running. A second run finds the row and leaves it.
    await step.do("open-report", DB_STEP, async () => {
      await startReport(database, p);
      log("report_started", ids);
    });

    // 2b. Step 14: a report over more than 12 months, started as an MCP
    // task, asks the user to confirm its size before it reads anything.
    if (p.confirm) {
      const stopped = await this.confirmSize(p, database, step, ids);
      if (stopped) return stopped;
    }

    // 3. The period's order lines, a page per step. The loop decides the next
    // page from the last step's result, so a replay builds the same step names
    // and gets each page back from Cloudflare without reading Neon again.
    // Why each page is idempotent: it only reads (plus writing the same
    // current_step again), and keyset paging gives the same rows for the same
    // starting point however often it runs.
    const lines: OrderLine[] = [];
    let after = { orderId: 0, productId: 0 };
    for (let page = 1; ; page++) {
      if (page > REPORT_LIMITS.maxPages) {
        const reason = `Stopped: this period has more than ${REPORT_LIMITS.maxPages * REPORT_LIMITS.pageSize} order lines, more than one report can hold. Try a shorter period.`;
        await step.do("fail-report", DB_STEP, async () => {
          await stopReport(database, p, "failed", reason);
          log("report_failed", { ...ids, reason: "too_many_lines" });
        });
        return { status: "failed", reportId: p.reportId, reason };
      }
      const name = `read-orders-page-${page}`;
      const result = await step.do(name, DB_STEP, () => readOrdersPage(database, p, after, name));
      lines.push(...result.lines);
      if (!result.next) break;
      after = result.next;
    }

    // 4. Totals by month, product and customer, and a short summary.
    // Why it is idempotent: a plain function of the lines (no database, clock
    // or randomness), so it gives the same answer every time.
    const report = await step.do("compute-totals", PURE_STEP, async () => {
      const totals = computeTotals(lines, p.periodStart, p.periodEnd);
      return { totals, summary: summarize(totals) };
    });

    // 5. Save it, if the starter may still have it. Step 16, authority at run
    // time: reading the pages can take a while (and retries can stretch it),
    // so the starter's membership is read from D1 again inside this step,
    // right before the write, not trusted from check-starter at the start.
    // Why it is idempotent: the check only reads, and each write only
    // changes a report that is still running, so a second run finds it
    // already awaiting approval (or refused) and writes nothing.
    const leftReason = "Stopped: the person who started this report is no longer a member of the company. Nothing was saved.";
    const saved = await step.do("save-report", DB_STEP, async () => {
      if (!(await resolveEnvelope(p.tenant))) {
        await stopReport(database, p, "refused", leftReason);
        log("report_refused", { ...ids, reason: "not_a_member", stage: "save" });
        return "refused_starter_left";
      }
      // Step 20: and the plan, again, right before the write.
      const endedNow = await planEndedSince(p.tenant.orgId, p.plan);
      if (endedNow !== null && p.plan !== undefined) {
        await stopReport(database, p, "refused", planEndedReason(p.plan, endedNow, "report"));
        log("report_refused", { ...ids, reason: "plan_ended", stage: "save" });
        return "refused_plan_ended";
      }
      const status = await saveReport(database, p, report.totals, report.summary);
      log("report_saved", { ...ids, status, lines: lines.length, orders: report.totals.orders });
      return status;
    });
    if (saved === "refused_starter_left") return { status: "refused", reportId: p.reportId, reason: leftReason };
    if (saved === "refused_plan_ended") return { status: "refused", reportId: p.reportId, reason: "Stopped: the company's plan ended before the report was saved. Nothing was saved." };
    if (saved !== "awaiting_approval") {
      // The report was no longer running (stopped by something else first).
      // Nothing to undo: say what it is instead.
      return { status: "failed", reportId: p.reportId, reason: `The report was already ${saved}; nothing was saved.` };
    }

    // 6. Wait for a company admin's approval (approve_report sends the event).
    //
    // What happens to the instance while it waits: nothing runs. run() stops
    // at this line, and Cloudflare keeps the instance's saved step results and
    // its place, with status "waiting". It uses no CPU, holds no Worker in
    // memory, opens no connection, and doesn't count toward the account's
    // concurrent-instance limit. A redeploy doesn't lose it. When the event
    // arrives (or arrived early: an event sent before the wait is kept for
    // it), Cloudflare starts run() again from the top; every finished step
    // returns its saved result without running, so it comes straight back
    // here with the event, and goes on. If nothing arrives in time,
    // waitForEvent throws, and the run marks the report expired instead of
    // failing with an error.
    //
    // A wait is not a step.do, so it is never retried: it ends once, with the
    // event or the timeout.
    let received: { payload: Record<string, string> };
    try {
      received = await step.waitForEvent<Record<string, string>>("wait-for-approval", {
        type: REPORT_APPROVAL.eventType,
        timeout: REPORT_APPROVAL.timeout,
      });
    } catch {
      const reason = `Expired: no company admin approved this report within ${REPORT_APPROVAL.timeout}. Start a new report.`;
      // Why it is idempotent: only a report still awaiting approval becomes
      // expired; a second run finds it expired and changes nothing.
      await step.do("expire-report", DB_STEP, async () => {
        await finishReport(database, p, { status: "expired", reason });
        log("report_expired", ids);
      });
      return { status: "expired", reportId: p.reportId, reason };
    }
    // Only approve_report sends this event, with values from the verified
    // token. Anything else is a bug: fail the run loudly rather than guess.
    const approval: ApprovalPayload = approvalPayloadSchema.parse(received.payload);

    // 7. Authority right before publishing, read from D1 now, never from the
    // moment of approval: the approver must still be an admin of this
    // company, and not the person who started the report (a second pair of
    // eyes); the starter must still be a member. Either may have been
    // demoted or removed between the approval and this step.
    // Why it is idempotent: it only reads.
    const check = await step.do("check-approval", DB_STEP, async () => {
      const [approver, starter] = await Promise.all([
        resolveEnvelope({ orgId: p.tenant.orgId, userId: approval.approverUserId, requestId: approval.requestId }),
        resolveEnvelope(p.tenant),
      ]);
      if (!starter) return { ok: false, reason: "Refused: the person who started this report is no longer a member of the company." };
      if (!approver) return { ok: false, reason: "Refused: the person who approved this report is no longer a member of the company." };
      if (approver.role !== "admin") return { ok: false, reason: "Refused: the person who approved this report is no longer a company admin." };
      if (approver.userId === p.tenant.userId) {
        return { ok: false, reason: "Refused: a report must be approved by a different admin than the person who started it." };
      }
      return { ok: true, reason: "" };
    });

    // 8. Publish, or end as refused with the reason.
    // Why it is idempotent: only a report still awaiting approval changes, so
    // a second run finds it published (or refused) and writes nothing.
    const finished = await step.do("publish-report", DB_STEP, async () => {
      const status = check.ok
        ? await finishReport(database, p, { status: "published", approvedBy: approval.approverUserId })
        : await finishReport(database, p, { status: "refused", reason: check.reason });
      log(check.ok ? "report_published" : "report_refused", { ...ids, approverUserId: approval.approverUserId, status });
      return status;
    });

    if (!check.ok) return { status: "refused", reportId: p.reportId, reason: check.reason };
    if (finished !== "published") {
      return { status: "failed", reportId: p.reportId, reason: `The report was already ${finished}; it was not published.` };
    }
    return { status: "published", reportId: p.reportId, approvedBy: approval.approverUserId };
  }

  // Waits for the user's answer to "this report covers N months and about M
  // orders: build it?", sent by tasks/update. Returns the run's outcome if
  // the run must stop here, or null to go on and build the report.
  private async confirmSize(
    p: ReportParams,
    database: DatabaseBinding,
    step: WorkflowStep,
    ids: Record<string, string>,
  ): Promise<ReportOutcome | null> {
    // Why it is idempotent: only a running report becomes
    // awaiting_confirmation; a second run finds it waiting and changes nothing.
    await step.do("ask-confirmation", DB_STEP, async () => {
      const status = await askConfirmation(database, p);
      log("report_confirmation_asked", { ...ids, status, months: p.confirm?.months, orders: p.confirm?.orders });
      return status;
    });

    // While it waits nothing runs and nothing is held (see the approval wait
    // below). An answer is used once: a wait is never retried.
    let answer: { go: true } | { go: false; reason: string };
    let payload: unknown = null;
    try {
      const received = await step.waitForEvent<Record<string, string | boolean>>("wait-for-confirmation", {
        type: REPORT_CONFIRMATION.eventType,
        timeout: REPORT_CONFIRMATION.timeout,
      });
      payload = received.payload;
    } catch {
      payload = null; // no answer in time
    }

    // Authority at the moment the answer is used, read from D1 now: the
    // answer must come from the company and user who started the report,
    // and that user must still be a member. A user removed while the report
    // waited can't answer at all (every /mcp request re-checks membership),
    // so the timeout path checks too, to give the real reason.
    // Why it is idempotent: it only reads.
    const checked = await step.do("check-confirmation", DB_STEP, async () => {
      const starter = await resolveEnvelope(p.tenant);
      if (!starter) {
        return { go: false, reason: "Cancelled: the person who started this report is no longer a member of the company." } as const;
      }
      if (payload === null) {
        return { go: false, reason: `Cancelled: nobody confirmed this report's size within ${REPORT_CONFIRMATION.timeout}. Nothing was built.` } as const;
      }
      const parsed = confirmationPayloadSchema.safeParse(payload);
      if (!parsed.success || parsed.data.orgId !== p.tenant.orgId || parsed.data.userId !== p.tenant.userId) {
        // Only tasks/update sends this event, for the run's own starter.
        // Anything else is refused rather than trusted.
        return { go: false, reason: "Cancelled: the answer did not come from the person who started this report." } as const;
      }
      if (!parsed.data.confirmed) return { go: false, reason: "Cancelled: you chose not to build this report." } as const;
      return { go: true } as const;
    });
    answer = checked;

    // Why it is idempotent: only a report still awaiting confirmation
    // changes; a second run finds it running (or cancelled) and writes nothing.
    const status = await step.do("answer-confirmation", DB_STEP, async () => {
      const after = await answerConfirmation(database, p, answer);
      log(answer.go ? "report_confirmed" : "report_cancelled", { ...ids, status: after, ...(answer.go ? {} : { reason: answer.reason }) });
      return after;
    });

    if (!answer.go) return { status: "cancelled", reportId: p.reportId, reason: answer.reason };
    if (status !== "running") {
      // Cancelled by the user (tasks/cancel) while the answer was on its way.
      return { status: "cancelled", reportId: p.reportId, reason: `The report was already ${status}; nothing was built.` };
    }
    return null;
  }
}
