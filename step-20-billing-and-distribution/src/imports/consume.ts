import type { ClientBase } from "pg";
import { errorForLog } from "../db/log-error";
import { placementOf } from "../db/router";
import { withTenant } from "../db/tenant";
import { publishEvents } from "../events/publish";
import { createOrder, OrderRefused } from "../sales/create-order";
import type { TenantEnvelope } from "../tenant/names";
import { type ImportMessage, type ImportRow, importMessageSchema } from "../schemas/imports";
import { planEndedReason, planEndedSince } from "../billing/plan-check";
import { resolveEnvelope } from "../tenant/context";
import { checkRow } from "./rows";

// The queue consumers for bulk imports (step 12), called by src/index.ts.
//
// Queues deliver every message at least once, sometimes twice, in any order,
// and retry a message that fails. So each message is handled in ONE database
// transaction that writes all of its rows or none of them, and each row is
// claimed by its key (org_id, import_id, row_no) in import_rows. A message
// that comes again finds its rows already there and skips them: a retry or a
// duplicate never makes a second order.
//
// Retry or not (the rule for every message):
//   retry  something outside the data failed and may work in a moment: Neon
//          or Hyperdrive unreachable, D1 unreachable (the membership check),
//          a dropped connection, a timeout. The transaction rolled back, so a
//          retry starts clean. After maxRetries (cloudflare.config.ts) the
//          message goes to the dead-letter queue.
//   ack    retrying would give the same answer: a malformed message, an import
//          that isn't this company's or this user's, an import already
//          refused, failed or done, a user who is no longer an admin, and a
//          bad row (recorded as failed, with its reason, so the user sees it).

export const DEAD_LETTER_SUFFIX = "-dlq";
export const isDeadLetterQueue = (queue: string) => queue.endsWith(DEAD_LETTER_SUFFIX);

type Outcome = "ack" | "retry";

// Wait longer after each failed try: 30 s, 60 s, 90 s... up to 5 minutes.
export const retryDelay = (attempts: number) => Math.min(30 * attempts, 300);

const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }));

// ---- the order-imports queue --------------------------------------------------

export async function consumeImportBatch(batch: MessageBatch<unknown>): Promise<void> {
  // One message at a time: each takes the company's order-number lock anyway.
  for (const message of batch.messages) {
    const outcome = await consumeImportMessage(message.body, message.attempts);
    if (outcome === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
    else message.ack();
  }
}

async function consumeImportMessage(body: unknown, attempts: number): Promise<Outcome> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) {
    // Not something bulk_import_orders sends. Retrying can't fix it.
    log("import_message_malformed", { issues: parsed.error.issues.length });
    return "ack";
  }
  const { tenant: envelope, importId, rows, plan: startedOn } = parsed.data;
  const ids = { importId, orgId: envelope.orgId, userId: envelope.userId, requestId: envelope.requestId, attempts };

  // Authority right before writing: the user's membership and role now, read
  // from D1, never the role they had when they started the import.
  let tenant: Awaited<ReturnType<typeof resolveEnvelope>>;
  try {
    tenant = await resolveEnvelope(envelope);
  } catch (error) {
    log("import_retry", { ...ids, stage: "membership", error: errorForLog(error) });
    return "retry";
  }

  // Step 20, the same rule for the plan: is the company still on the plan
  // this import was started on? A cancellation while the rows waited means
  // the rest is not imported on a plan the company no longer has.
  let planNow: Awaited<ReturnType<typeof planEndedSince>>;
  try {
    planNow = await planEndedSince(envelope.orgId, startedOn);
  } catch (error) {
    log("import_retry", { ...ids, stage: "plan", error: errorForLog(error) });
    return "retry";
  }

  try {
    if (!tenant || tenant.role !== "admin") {
      const reason = !tenant
        ? "Stopped: the person who started this import is no longer a member of the company. Rows not yet saved were not imported."
        : "Stopped: the person who started this import is no longer a company admin. Rows not yet saved were not imported.";
      // The company's database, to record the refusal. The envelope's company
      // is only used to find the import it started; nothing is written for it.
      const { database } = await placementOf(envelope.orgId);
      await withTenant(envelope.orgId, (db) => refuseImport(db, envelope.orgId, envelope.userId, importId, reason), database);
      log("import_refused", { ...ids, reason: !tenant ? "not_a_member" : "not_an_admin" });
      return "ack";
    }

    if (planNow !== null && startedOn !== undefined) {
      const reason = planEndedReason(startedOn, planNow, "import");
      await withTenant(tenant.orgId, (db) => refuseImport(db, tenant.orgId, envelope.userId, importId, reason), tenant.database);
      log("import_refused", { ...ids, reason: "plan_ended", startedOn, planNow });
      return "ack";
    }

    // Through the step 7 tenant router: the company's own database, with
    // app.tenant_id set for this transaction, so row-level security applies.
    const result = await withTenant(tenant.orgId, (db) => writeRows(db, envelope, importId, rows), tenant.database);
    log("import_batch", { ...ids, ...result });
    // Each saved order wrote its order.created (and maybe the month's
    // threshold) in that transaction, now committed: tell the events queue
    // (step 15). Never throws; the sweeper covers a lost message.
    if (result.saved > 0) await publishEvents(envelope);
    return "ack";
  } catch (error) {
    // Rolled back: nothing from this message was written.
    log("import_retry", { ...ids, stage: "write", error: errorForLog(error) });
    return "retry";
  }
}

type BatchResult = { saved: number; failed: number; skipped: number; status: string };

// `actor` is the import's envelope, already checked against the member table
// (resolveEnvelope above): its company and user are the verified ones.
async function writeRows(db: ClientBase, actor: TenantEnvelope, importId: string, rows: ImportRow[]): Promise<BatchResult> {
  const { orgId, userId } = actor;
  // FOR UPDATE: two copies of one message (or two messages of one import)
  // take turns here, so the second sees the first's rows.
  const found = await lockImport(db, orgId, importId);
  if (!found || found.user_id !== userId) return { saved: 0, failed: 0, skipped: rows.length, status: "not_found" };
  if (found.status !== "queued" && found.status !== "running") {
    return { saved: 0, failed: 0, skipped: rows.length, status: found.status };
  }
  if (found.status === "queued") {
    await db.query("update imports set status = 'running' where org_id = $1 and import_id = $2", [orgId, importId]);
  }

  const done = await rowsAlreadyRecorded(db, orgId, importId, rows);
  const result: BatchResult = { saved: 0, failed: 0, skipped: 0, status: "running" };

  for (const row of rows) {
    if (done.has(row.rowNo)) {
      result.skipped++; // a retry or a duplicate delivery: this row is already handled
      continue;
    }
    const check = checkRow(row);
    if (!check.ok) {
      await recordRow(db, orgId, importId, row.rowNo, { failed: check.reason });
      result.failed++;
      continue;
    }
    // A savepoint per row: an order refused by the database checks (unknown
    // customer or product) is undone on its own, and the batch goes on.
    await db.query("savepoint import_row");
    try {
      const order = await createOrder(db, orgId, check.order, actor);
      await recordRow(db, orgId, importId, row.rowNo, { orderId: order.order_id });
      await db.query("release savepoint import_row");
      result.saved++;
    } catch (error) {
      if (!(error instanceof OrderRefused)) throw error; // not about the row: roll back and retry the message
      await db.query("rollback to savepoint import_row");
      await recordRow(db, orgId, importId, row.rowNo, { failed: firstSentence(error.message) });
      result.failed++;
    }
  }

  result.status = (await finishIfComplete(db, orgId, importId)) ? "done" : "running";
  return result;
}

// ---- the dead-letter queue -----------------------------------------------------

// Messages that failed maxRetries times. Their rows were never written (each
// try rolled back), so each is recorded as failed with a reason, and the
// import finishes instead of waiting forever. No orders are written here, so
// no role check: this only completes the record of an import the company's
// own admin started, found by its company, id and user.
export async function consumeDeadLetterBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const outcome = await consumeDeadLetterMessage(message.body);
    if (outcome === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
    else message.ack();
  }
}

export const DEAD_LETTER_REASON =
  "Could not be saved after several tries (the database could not be reached). Nothing was saved for this row; import it again.";

async function consumeDeadLetterMessage(body: unknown): Promise<Outcome> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) {
    log("import_dead_letter_malformed", { issues: parsed.error.issues.length });
    return "ack";
  }
  const message: ImportMessage = parsed.data;
  const { orgId, userId, requestId } = message.tenant;
  try {
    const { database } = await placementOf(orgId);
    const marked = await withTenant(orgId, (db) => failRemainingRows(db, message), database);
    log("import_dead_letter", { importId: message.importId, orgId, userId, requestId, marked });
    return "ack";
  } catch (error) {
    log("import_dead_letter_retry", { importId: message.importId, orgId, requestId, error: errorForLog(error) });
    return "retry";
  }
}

async function failRemainingRows(db: ClientBase, message: ImportMessage): Promise<number> {
  const { orgId, userId } = message.tenant;
  const found = await lockImport(db, orgId, message.importId);
  if (!found || found.user_id !== userId) return 0;
  // A refused or failed import is already finished, with its own reason.
  if (found.status !== "queued" && found.status !== "running") return 0;

  // Rows a lost earlier try did save are already recorded and keep their result.
  const inserted = await db.query(
    `insert into import_rows (org_id, import_id, row_no, status, reason)
     select $1, $2, row_no, 'failed', $4 from unnest($3::int[]) as r(row_no)
     on conflict (org_id, import_id, row_no) do nothing`,
    [orgId, message.importId, message.rows.map((row) => row.rowNo), DEAD_LETTER_REASON],
  );
  await finishIfComplete(db, orgId, message.importId);
  return inserted.rowCount ?? 0;
}

// ---- shared helpers ----------------------------------------------------------------

async function lockImport(db: ClientBase, orgId: string, importId: string) {
  const { rows } = await db.query<{ status: string; user_id: string }>(
    "select status, user_id from imports where org_id = $1 and import_id = $2 for update",
    [orgId, importId],
  );
  return rows[0];
}

async function rowsAlreadyRecorded(db: ClientBase, orgId: string, importId: string, rows: ImportRow[]): Promise<Set<number>> {
  const { rows: found } = await db.query<{ row_no: number }>(
    "select row_no from import_rows where org_id = $1 and import_id = $2 and row_no = any($3::int[])",
    [orgId, importId, rows.map((row) => row.rowNo)],
  );
  return new Set(found.map((row) => row.row_no));
}

async function recordRow(
  db: ClientBase,
  orgId: string,
  importId: string,
  rowNo: number,
  outcome: { orderId: number } | { failed: string },
): Promise<void> {
  if ("orderId" in outcome) {
    await db.query(
      "insert into import_rows (org_id, import_id, row_no, status, order_id) values ($1, $2, $3, 'saved', $4)",
      [orgId, importId, rowNo, outcome.orderId],
    );
  } else {
    await db.query(
      "insert into import_rows (org_id, import_id, row_no, status, reason) values ($1, $2, $3, 'failed', $4)",
      [orgId, importId, rowNo, clip(outcome.failed)],
    );
  }
}

// Done once every row has a result. True if this call finished it.
async function finishIfComplete(db: ClientBase, orgId: string, importId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `update imports set status = 'done', finished_at = now()
     where org_id = $1 and import_id = $2 and status in ('queued', 'running')
       and total_rows = (select count(*) from import_rows where org_id = $1 and import_id = $2)`,
    [orgId, importId],
  );
  return (rowCount ?? 0) > 0;
}

async function refuseImport(db: ClientBase, orgId: string, userId: string, importId: string, reason: string): Promise<void> {
  await db.query(
    `update imports set status = 'refused', reason = $4, finished_at = now()
     where org_id = $1 and import_id = $2 and user_id = $3 and status in ('queued', 'running')`,
    [orgId, importId, userId, reason],
  );
}

// createOrder's refusals end with advice for the model ("Look it up with
// get_sales_summary..."); the user needs only what was wrong.
const firstSentence = (text: string) => {
  const end = text.indexOf(". ");
  return end === -1 ? text : text.slice(0, end + 1);
};

const clip = (text: string) => (text.length <= 300 ? text : `${text.slice(0, 297)}...`);
