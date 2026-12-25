import { planCodeSchema } from "./plan";
import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant/names";

// Bulk order imports (step 12): the limits, the queue message and the tool's
// result. One schema per shape, so the producer, the consumer and the tests
// all agree on it.

export const IMPORT_LIMITS = {
  // The CSV text, in UTF-8 bytes. Enough for 1,000 rows of four numbers and
  // a date, small enough that a model can send it in one tool call.
  maxBytes: 100_000,
  maxRows: 1000,
  // Rows per queue message. 1,000 rows make 20 messages, one sendBatch call
  // (at most 100 messages and 256 KB).
  rowsPerMessage: 50,
  // A message keeps at most this many values per row, each at most this
  // long. The consumer needs four; a fifth tells it the row had too many.
  // This keeps every message far below Queues' 128 KB limit, whatever the
  // CSV holds.
  fieldsPerRow: 5,
  fieldChars: 40,
} as const;

// The header the CSV must start with: one order of one product per row.
// order_date may be empty (today, UTC).
export const IMPORT_COLUMNS = ["customer_id", "product_id", "quantity", "order_date"] as const;

// One CSV row as the tool read it: its number (1 = the first row after the
// header) and its values as text. The consumer checks the values, so a bad
// row becomes a failed row with a reason rather than a failed message.
export const importRowSchema = z.strictObject({
  rowNo: z.number().int().min(1).max(IMPORT_LIMITS.maxRows),
  fields: z.array(z.string().max(IMPORT_LIMITS.fieldChars)).max(IMPORT_LIMITS.fieldsPerRow),
});
export type ImportRow = z.infer<typeof importRowSchema>;

// What goes on the learn-mcp-step-20-order-imports queue. `tenant` is the
// step 7 envelope (company, user, request) taken from the verified token;
// the consumer re-checks that user's membership and role before it writes.
export const importMessageSchema = z.strictObject({
  tenant: tenantEnvelopeSchema,
  importId: z.uuid(),
  rows: z.array(importRowSchema).min(1).max(IMPORT_LIMITS.rowsPerMessage),
  // Step 20: the company's plan when the import was started, so the consumer
  // can stop if a cancellation leaves a smaller plan. Absent on messages
  // queued before step 20.
  plan: planCodeSchema.optional(),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

// bulk_import_orders' structured result.
export const importStartedSchema = z.object({
  import_id: z.string().describe("The import's id. Pass it to get_import_status to follow it."),
  rows: z.number().int().describe("Data rows queued (the header is not counted)."),
  batches: z.number().int().describe(`Queue messages sent, ${IMPORT_LIMITS.rowsPerMessage} rows each.`),
  status: z.literal("queued").describe("Always queued: the orders are written in the background."),
});
export type ImportStarted = z.infer<typeof importStartedSchema>;

// The status schemas live in import-status.ts (no server imports, so the
// widgets can use them); everything else imports them from here.
export * from "./import-status";
