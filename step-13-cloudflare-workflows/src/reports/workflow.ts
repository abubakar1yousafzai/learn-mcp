import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { isDatabaseBinding } from "../../db/databases";
import { placementOf } from "../db/router";
import {
  type ApprovalPayload,
  approvalPayloadSchema,
  type OrderLine,
  REPORT_APPROVAL,
  REPORT_LIMITS,
  type ReportOutcome,
  type ReportParams,
  reportParamsSchema,
} from "../schemas/reports";
import { resolveEnvelope } from "../tenant/context";
import { finishReport, readOrdersPage, saveReport, startReport, stopReport } from "./store";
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
//   open-report            Neon: the report row, status running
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
    // The params were made by start_sales_report from the verified token.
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

    // 2. The report row. Why it is idempotent: insert-or-update on the
    // report's key (org_id, report_id), and the update only touches a report
    // that is still running. A second run finds the row and leaves it.
    await step.do("open-report", DB_STEP, async () => {
      await startReport(database, p);
      log("report_started", ids);
    });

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

    // 5. Save it. Why it is idempotent: the update only changes a report that
    // is still running, so a second run finds it already awaiting approval
    // and writes nothing.
    const saved = await step.do("save-report", DB_STEP, async () => {
      const status = await saveReport(database, p, report.totals, report.summary);
      log("report_saved", { ...ids, status, lines: lines.length, orders: report.totals.orders });
      return status;
    });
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
}
