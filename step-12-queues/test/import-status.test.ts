import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import worker from "../src/index";
import type { ImportMessage } from "../src/schemas/imports";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";
import { addMember } from "./tenancy/fixtures";

// get_import_status (step 12): rows saved, failed rows with reasons, whether
// the import is finished, for the signed-in user's own imports only, and a
// small answer even when hundreds of rows fail.

const HEADER = "customer_id,product_id,quantity,order_date";

let admin: TestUser;
let customerId: number;
let productId: number;

// Starts an import and delivers its messages to the queue consumer, as
// Queues would. Returns the import id.
async function importAndRun(user: TestUser, rows: string[], deliver = true): Promise<string> {
  const messages: ImportMessage[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const { body } of batch) messages.push(body);
    return {} as QueueSendBatchResponse; // the tool doesn't read the response
  });
  let importId: string;
  try {
    const started = await callTool(user, "bulk_import_orders", { csv: [HEADER, ...rows].join("\n") });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    importId = started.structuredContent.import_id;
  } finally {
    spy.mockRestore();
  }
  if (deliver) {
    const batch = createMessageBatch(
      "learn-mcp-step-12-order-imports",
      messages.map((body, n) => ({ id: `status-${importId}-${n}`, timestamp: new Date(), attempts: 1, body })),
    );
    const ctx = createExecutionContext();
    await worker.queue!(batch as MessageBatch<unknown>);
    await getQueueResult(batch, ctx);
  }
  return importId;
}

beforeAll(async () => {
  admin = await signUpAndGetToken("Ines Importer");
  await withOwnerDb(async (db) => {
    await seedCompany(db, admin.orgId);
    customerId = (await db.query("select customer_id from customers where org_id = $1 order by customer_id limit 1", [admin.orgId])).rows[0].customer_id;
    productId = (await db.query("select product_id from products where org_id = $1 order by product_id limit 1", [admin.orgId])).rows[0].product_id;
  });
});

describe("get_import_status", () => {
  it("reports a queued import as not finished, with every row still waiting", async () => {
    const importId = await importAndRun(admin, [`${customerId},${productId},1,`], false);
    const result = await callTool(admin, "get_import_status", { import_id: importId });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.import).toMatchObject({
      import_id: importId, status: "queued", finished: false, total_rows: 1, rows_saved: 0, rows_failed: 0, rows_waiting: 1,
    });
    expect(result.content[0].text).toMatch(/check again in a little while/);
  });

  it("reports saved and failed rows with their reasons once finished", async () => {
    const importId = await importAndRun(admin, [
      `${customerId},${productId},2,`,
      `999999,${productId},1,`,
      `${customerId},${productId},0,`,
    ]);
    const result = await callTool(admin, "get_import_status", { import_id: importId });
    expect(result.structuredContent.import).toMatchObject({
      status: "done", finished: true, total_rows: 3, rows_saved: 1, rows_failed: 2, rows_waiting: 0,
      failed_rows: [
        { row_no: 2, reason: "customer_id 999999 was not found in your company." },
        { row_no: 3, reason: "quantity must be a whole number from 1 to 1000." },
      ],
      failure_reasons: [],
    });
    expect(result.content[0].text).toMatch(/1 of 3 saved, 2 failed/);
    expect(result.content[0].text).toMatch(/row 2: customer_id 999999/);
  });

  it("keeps the answer small when many rows fail: 10 listed, the rest summed up by reason", async () => {
    const rows = [
      ...Array.from({ length: 30 }, () => `999999,${productId},1,`),
      ...Array.from({ length: 20 }, () => `${customerId},${productId},5000,`),
      `${customerId},${productId},1,`,
    ];
    const importId = await importAndRun(admin, rows);
    const result = await callTool(admin, "get_import_status", { import_id: importId });
    const status = result.structuredContent.import;
    expect(status).toMatchObject({ finished: true, rows_saved: 1, rows_failed: 50 });
    expect(status.failed_rows).toHaveLength(10);
    expect(status.failure_reasons).toEqual([
      { reason: "customer_id 999999 was not found in your company.", rows: 30 },
      { reason: "quantity must be a whole number from 1 to 1000.", rows: 20 },
    ]);
    expect(result.content[0].text).toMatch(/and 40 more failed rows/);
    // Small enough for a model's context, whatever the import's size.
    expect(JSON.stringify(result).length).toBeLessThan(4000);
  });

  it("lists the user's latest imports, newest first, when no id is given", async () => {
    const result = await callTool(admin, "get_import_status", {});
    expect(result.structuredContent.import).toBeNull();
    const recent = result.structuredContent.recent;
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.length).toBeLessThanOrEqual(5);
    const times = recent.map((s: { created_at: string }) => s.created_at);
    expect(times).toEqual([...times].sort().reverse());
  });

  it("shows only the signed-in user's own imports, even inside the same company", async () => {
    const importId = await importAndRun(admin, [`${customerId},${productId},1,`], false);
    const colleague = await addMember("Moiz Member", admin);

    const guessed = await callTool(colleague, "get_import_status", { import_id: importId });
    expect(guessed.isError).toBe(true);
    expect(guessed.content[0].text).toMatch(/No import .* was found among your imports/);
    const unknown = await callTool(colleague, "get_import_status", { import_id: crypto.randomUUID() });
    // An id that never existed gets the same words.
    expect(unknown.content[0].text.replace(/[0-9a-f-]{36}/, "ID")).toBe(guessed.content[0].text.replace(/[0-9a-f-]{36}/, "ID"));

    const listed = await callTool(colleague, "get_import_status", {});
    expect(listed.structuredContent.recent).toEqual([]);
    expect(listed.content[0].text).toMatch(/no imports yet/);
  });

  it("refuses an import_id that isn't an id, with a clear message", async () => {
    const result = await callTool(admin, "get_import_status", { import_id: "my last import" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/import_id must be the id bulk_import_orders returned/);
  });
});
