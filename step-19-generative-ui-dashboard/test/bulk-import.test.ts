import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseImportCsv } from "../src/imports/csv";
import { type ImportMessage, importMessageSchema, IMPORT_LIMITS } from "../src/schemas/imports";
import { addMember } from "./tenancy/fixtures";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// bulk_import_orders (step 12): the CSV checks, the import record in Neon,
// and the messages it puts on the queue. The queue's sendBatch is captured
// here rather than delivered, so these tests see exactly what was sent; the
// consumer that writes the orders has its own tests.

const HEADER = "customer_id,product_id,quantity,order_date";
const csvOf = (rows: string[]) => [HEADER, ...rows].join("\n");
const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => `1,1,${(i % 9) + 1},`);

describe("parseImportCsv", () => {
  it("reads rows after the header, numbering them from 1", () => {
    expect(parseImportCsv(csvOf(["3,10,12,2026-12-01", "7,14,100,"]))).toEqual({
      ok: true,
      rows: [
        { rowNo: 1, fields: ["3", "10", "12", "2026-12-01"] },
        { rowNo: 2, fields: ["7", "14", "100", ""] },
      ],
    });
  });

  it("accepts the header in any case and with spaces, CRLF line ends, a byte-order mark and blank lines", () => {
    const text = "﻿ Customer_ID , Product_ID,QUANTITY,order_date\r\n\r\n1,2,3,\r\n";
    expect(parseImportCsv(text)).toEqual({ ok: true, rows: [{ rowNo: 1, fields: ["1", "2", "3", ""] }] });
  });

  it("reads quoted values, with a doubled quote inside", () => {
    const parsed = parseImportCsv(csvOf(['"1","2","3,5","say ""hi"""']));
    expect(parsed).toEqual({ ok: true, rows: [{ rowNo: 1, fields: ["1", "2", "3,5", 'say "hi"'] }] });
  });

  it("keeps a row's values short and at most one extra, so a message stays small", () => {
    const parsed = parseImportCsv(csvOf([`1,2,3,${"x".repeat(500)},5,6,7,8`]));
    expect(parsed.ok && parsed.rows[0]!.fields).toEqual(["1", "2", "3", "x".repeat(IMPORT_LIMITS.fieldChars), "5"]);
  });

  it("refuses a wrong header, no rows, too many rows, too many bytes and an unclosed quote, each saying what to fix", () => {
    const cases: [string, RegExp][] = [
      ["customer,product,qty,date\n1,2,3,", /first line must be the header customer_id,product_id,quantity,order_date/],
      [HEADER, /no rows to import/],
      [csvOf(rowsOf(IMPORT_LIMITS.maxRows + 1)), /1001 rows; the limit is 1000/],
      [csvOf(["1,2,3," + " ".repeat(IMPORT_LIMITS.maxBytes)]), /the limit is 100,000/],
      [csvOf(['1,2,"3,']), /never closed/],
    ];
    for (const [text, message] of cases) {
      const parsed = parseImportCsv(text);
      expect(parsed.ok, text.slice(0, 40)).toBe(false);
      expect(!parsed.ok && parsed.error).toMatch(message);
    }
  });
});

describe("bulk_import_orders", () => {
  let admin: TestUser;
  let member: TestUser;
  let sent: ImportMessage[][];

  // Captures each sendBatch call instead of delivering it.
  const capture = () => {
    sent = [];
    return vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      sent.push(Array.from(batch, ({ body }) => body));
      return {} as QueueSendBatchResponse; // the tool doesn't read the response
    });
  };

  const importRow = (importId: string) =>
    withOwnerDb(async (db) =>
      (
        await db.query(
          "select user_id, total_rows, batches, status, reason from imports where org_id = $1 and import_id = $2",
          [admin.orgId, importId],
        )
      ).rows[0],
    );
  const importCount = () =>
    withOwnerDb(async (db) => (await db.query<{ n: number }>("select count(*)::int as n from imports where org_id = $1", [admin.orgId])).rows[0]!.n);

  beforeAll(async () => {
    admin = await signUpAndGetToken("Imran Importer");
    member = await addMember("Mona Member", admin);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records the import, sends the rows in messages of 50 with the tenant envelope, and answers with the import id", async () => {
    capture();
    const result = await callTool(admin, "bulk_import_orders", { csv: csvOf(rowsOf(120)) });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);

    const { import_id, rows, batches, status } = result.structuredContent;
    expect({ rows, batches, status }).toEqual({ rows: 120, batches: 3, status: "queued" });
    expect(result.content[0].text).toContain(import_id);

    // One sendBatch call with three messages of 50, 50 and 20 rows.
    expect(sent).toHaveLength(1);
    const messages = sent[0]!;
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages.flatMap((m) => m.rows.map((r) => r.rowNo))).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    for (const message of messages) {
      // The shape the consumer will parse, and the company and user from the token.
      expect(importMessageSchema.safeParse(message).success).toBe(true);
      expect(message.importId).toBe(import_id);
      expect(message.tenant).toMatchObject({ orgId: admin.orgId, userId: admin.userId });
    }

    expect(await importRow(import_id)).toEqual({ user_id: admin.userId, total_rows: 120, batches: 3, status: "queued", reason: null });
  });

  it("refuses a member with 403, and records and sends nothing", async () => {
    capture();
    const before = await importCount();
    const result = await callTool(member, "bulk_import_orders", { csv: csvOf(["1,1,1,"]) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins can import orders in bulk/);
    expect(sent).toHaveLength(0);
    expect(await importCount()).toBe(before);
  });

  it("refuses a file it can't read, saying what to fix, and records and sends nothing", async () => {
    capture();
    const before = await importCount();
    const result = await callTool(admin, "bulk_import_orders", { csv: "customer,product\n1,1" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Nothing was imported\. The first line must be the header/);
    expect(sent).toHaveLength(0);
    expect(await importCount()).toBe(before);
  });

  it("marks the import failed and says nothing was imported when the queue can't be reached", async () => {
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockRejectedValue(new Error("queue down"));
    const result = await callTool(admin, "bulk_import_orders", { csv: csvOf(["1,1,1,"]) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/nothing was imported/);

    const latest = await withOwnerDb(async (db) =>
      (
        await db.query(
          "select status, reason, finished_at is not null as finished from imports where org_id = $1 order by created_at desc limit 1",
          [admin.orgId],
        )
      ).rows[0],
    );
    expect(latest).toEqual({ status: "failed", reason: "The rows could not be queued. Nothing was imported.", finished: true });
  });
});
