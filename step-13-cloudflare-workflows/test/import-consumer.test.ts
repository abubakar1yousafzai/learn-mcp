import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import worker from "../src/index";
import { connection } from "../src/db/client";
import { DEAD_LETTER_REASON, retryDelay } from "../src/imports/consume";
import type { ImportMessage } from "../src/schemas/imports";
import { removeFromCompany, setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// The queue consumers (step 12): every test starts a real import with
// bulk_import_orders, captures the messages it would queue, and hands them to
// the Worker's queue() handler itself, so it can deliver a message twice,
// change the user's role in between, or send one to the dead-letter queue.

const QUEUE = "learn-mcp-step-13-order-imports";
const DLQ = `${QUEUE}-dlq`;
const HEADER = "customer_id,product_id,quantity,order_date";

let admin: TestUser;
let customerId: number;
let productId: number;
let nextMessageId = 0;

// Starts an import and returns its id and the messages it queued.
async function startImport(user: TestUser, rows: string[]): Promise<{ importId: string; messages: ImportMessage[] }> {
  const messages: ImportMessage[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const { body } of batch) messages.push(body);
    return {} as QueueSendBatchResponse; // the tool doesn't read the response
  });
  try {
    const result = await callTool(user, "bulk_import_orders", { csv: [HEADER, ...rows].join("\n") });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return { importId: result.structuredContent.import_id, messages };
  } finally {
    spy.mockRestore();
  }
}

// Delivers messages to the Worker's queue() handler, as Queues would, and
// returns which were acked and which retried.
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: `msg-${nextMessageId++}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  // queue() reads only the batch (it never needs env or ctx).
  await worker.queue!(batch as MessageBatch<unknown>);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.length, retried: result.retryMessages.length, result };
}

const importOf = (orgId: string, importId: string) =>
  withOwnerDb(async (db) => (await db.query("select status, reason, finished_at is not null as finished from imports where org_id = $1 and import_id = $2", [orgId, importId])).rows[0]);
const rowsOf = (orgId: string, importId: string) =>
  withOwnerDb(async (db) =>
    (await db.query("select row_no, status, order_id is not null as has_order, reason from import_rows where org_id = $1 and import_id = $2 order by row_no", [orgId, importId])).rows,
  );
const orderCount = (orgId: string) =>
  withOwnerDb(async (db) => (await db.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId])).rows[0]!.n);

beforeAll(async () => {
  admin = await signUpAndGetToken("Cyrus Consumer");
  await withOwnerDb(async (db) => {
    await seedCompany(db, admin.orgId);
    customerId = (await db.query("select customer_id from customers where org_id = $1 order by customer_id limit 1", [admin.orgId])).rows[0].customer_id;
    productId = (await db.query("select product_id from products where org_id = $1 order by product_id limit 1", [admin.orgId])).rows[0].product_id;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the order-imports consumer", () => {
  it("saves good rows, records each bad row with its reason, and finishes the import", async () => {
    const before = await orderCount(admin.orgId);
    const { importId, messages } = await startImport(admin, [
      `${customerId},${productId},3,2026-01-15`, // good
      `999999,${productId},1,`, // no such customer
      `${customerId},${productId},0,`, // bad quantity
      `${customerId},${productId},1,2999-01-01`, // in the future
      `${customerId},${productId},1,,extra`, // too many values
    ]);

    expect(await deliver(QUEUE, messages)).toMatchObject({ acked: 1, retried: 0 });

    expect(await rowsOf(admin.orgId, importId)).toEqual([
      { row_no: 1, status: "saved", has_order: true, reason: null },
      { row_no: 2, status: "failed", has_order: false, reason: "customer_id 999999 was not found in your company." },
      { row_no: 3, status: "failed", has_order: false, reason: "quantity must be a whole number from 1 to 1000." },
      { row_no: 4, status: "failed", has_order: false, reason: "order_date can't be in the future." },
      { row_no: 5, status: "failed", has_order: false, reason: expect.stringMatching(/^The row has more than 4 values/) },
    ]);
    expect(await orderCount(admin.orgId)).toBe(before + 1);
    expect(await importOf(admin.orgId, importId)).toEqual({ status: "done", reason: null, finished: true });
  });

  it("never makes a second order when a message comes again, and finishes only when every message is in", async () => {
    const before = await orderCount(admin.orgId);
    const { importId, messages } = await startImport(admin, [
      `${customerId},${productId},1,`,
      `${customerId},${productId},2,`,
      `${customerId},${productId},3,`,
    ]);
    // Split the one message in two, as a bigger import would be.
    const [whole] = messages;
    const first = { ...whole!, rows: whole!.rows.slice(0, 2) };
    const second = { ...whole!, rows: whole!.rows.slice(2) };

    await deliver(QUEUE, [first]);
    expect((await importOf(admin.orgId, importId)).status).toBe("running");
    // The same message again (a retry whose ack was lost): skipped.
    expect(await deliver(QUEUE, [first], 2)).toMatchObject({ acked: 1, retried: 0 });
    expect(await orderCount(admin.orgId)).toBe(before + 2);

    await deliver(QUEUE, [second]);
    expect(await orderCount(admin.orgId)).toBe(before + 3);
    expect((await rowsOf(admin.orgId, importId)).map((row) => row.status)).toEqual(["saved", "saved", "saved"]);
    expect((await importOf(admin.orgId, importId)).status).toBe("done");
  });

  it("retries the message, writing nothing, when the database can't be reached", async () => {
    const before = await orderCount(admin.orgId);
    const { importId, messages } = await startImport(admin, [`${customerId},${productId},1,`]);

    vi.spyOn(connection, "url").mockReturnValue("postgresql://nobody:nothing@127.0.0.1:9/none");
    const down = await deliver(QUEUE, messages);
    vi.restoreAllMocks();
    expect(down).toMatchObject({ acked: 0, retried: 1 });
    // getQueueResult doesn't report the delay asked for, so the delay rule
    // is checked on its own: 30 s more after each try, at most 5 minutes.
    expect([retryDelay(1), retryDelay(2), retryDelay(20)]).toEqual([30, 60, 300]);
    expect(await orderCount(admin.orgId)).toBe(before);

    // The retry, once the database is back, saves it once.
    await deliver(QUEUE, messages, 2);
    expect(await orderCount(admin.orgId)).toBe(before + 1);
    expect((await importOf(admin.orgId, importId)).status).toBe("done");
  });

  it("acks a message it can't read, without retrying it", async () => {
    expect(await deliver(QUEUE, [{ hello: "world" }])).toMatchObject({ acked: 1, retried: 0 });
  });
});

describe("authority at run time", () => {
  it("stops the import, with a reason, when the admin who started it was demoted", async () => {
    const boss = await signUpAndGetToken("Dina Demoted");
    await withOwnerDb((db) => seedCompany(db, boss.orgId));
    const { importId, messages } = await startImport(boss, ["1,1,1,"]);
    const before = await orderCount(boss.orgId);

    await setRole(boss, "member");
    expect(await deliver(QUEUE, messages)).toMatchObject({ acked: 1, retried: 0 });

    expect(await orderCount(boss.orgId)).toBe(before);
    expect(await importOf(boss.orgId, importId)).toEqual({
      status: "refused",
      reason: expect.stringMatching(/no longer a company admin/),
      finished: true,
    });
  });

  it("stops the import, with a reason, when the admin who started it was removed", async () => {
    const gone = await signUpAndGetToken("Rafi Removed");
    await withOwnerDb((db) => seedCompany(db, gone.orgId));
    const { importId, messages } = await startImport(gone, ["1,1,1,"]);
    const before = await orderCount(gone.orgId);

    await removeFromCompany(gone);
    expect(await deliver(QUEUE, messages)).toMatchObject({ acked: 1, retried: 0 });

    expect(await orderCount(gone.orgId)).toBe(before);
    expect(await importOf(gone.orgId, importId)).toMatchObject({ status: "refused", reason: expect.stringMatching(/no longer a member/) });
  });
});

describe("tenant isolation", () => {
  it("a message whose envelope names another company or user can't touch the import or write anything", async () => {
    const other = await signUpAndGetToken("Olga Other");
    await withOwnerDb((db) => seedCompany(db, other.orgId));
    const { importId, messages } = await startImport(admin, [`${customerId},${productId},1,`]);
    const [message] = messages;
    const adminBefore = await orderCount(admin.orgId);
    const otherBefore = await orderCount(other.orgId);

    // The other company's admin, with our import's id: their own database
    // has no such import, so nothing happens anywhere.
    const asOther = { ...message!, tenant: { ...message!.tenant, orgId: other.orgId, userId: other.userId } };
    expect(await deliver(QUEUE, [asOther])).toMatchObject({ acked: 1, retried: 0 });
    // Our company with another user: not a member here, so refused, and the
    // refusal can't mark our admin's import either.
    const otherUserHere = { ...message!, tenant: { ...message!.tenant, userId: other.userId } };
    expect(await deliver(QUEUE, [otherUserHere])).toMatchObject({ acked: 1, retried: 0 });

    expect(await orderCount(admin.orgId)).toBe(adminBefore);
    expect(await orderCount(other.orgId)).toBe(otherBefore);
    expect((await importOf(admin.orgId, importId)).status).toBe("queued");
    expect(await rowsOf(admin.orgId, importId)).toEqual([]);
  });
});

describe("the dead-letter consumer", () => {
  it("marks the given-up message's unsaved rows failed with a reason, keeps saved ones, and finishes the import", async () => {
    const { importId, messages } = await startImport(admin, [`${customerId},${productId},1,`, `${customerId},${productId},2,`]);
    const [whole] = messages;
    // Row 1 was saved by an earlier try; the whole message then ran out of retries.
    await deliver(QUEUE, [{ ...whole!, rows: whole!.rows.slice(0, 1) }]);

    expect(await deliver(DLQ, [whole])).toMatchObject({ acked: 1, retried: 0 });
    expect(await rowsOf(admin.orgId, importId)).toEqual([
      { row_no: 1, status: "saved", has_order: true, reason: null },
      { row_no: 2, status: "failed", has_order: false, reason: DEAD_LETTER_REASON },
    ]);
    expect((await importOf(admin.orgId, importId)).status).toBe("done");

    // Again (at least once delivery): nothing changes.
    expect(await deliver(DLQ, [whole])).toMatchObject({ acked: 1, retried: 0 });
    expect(await rowsOf(admin.orgId, importId)).toHaveLength(2);
  });
});
