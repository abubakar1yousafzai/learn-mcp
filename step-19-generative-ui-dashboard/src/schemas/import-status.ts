import { z } from "zod";

// What an import looks like from outside (step 12): the answers
// get_import_status gives. Kept apart from src/schemas/imports.ts, and
// importing nothing but zod, so the dashboard widget can use the same schemas
// in the browser without pulling in the server's tenant code.

// get_import_status: kept small for the model's context. At most
// failedShown failed rows are listed one by one; past that, failures are
// also summed up by reason (at most reasonsShown reasons).
export const STATUS_LIMITS = { failedShown: 10, reasonsShown: 5, recent: 5 } as const;

const importStatusFields = {
  import_id: z.string(),
  status: z
    .enum(["queued", "running", "done", "refused", "failed"])
    .describe("queued and running: still working. done: every row has a result. refused or failed: stopped, see reason."),
  finished: z.boolean().describe("True once nothing more will happen to this import."),
  total_rows: z.number().int(),
  rows_saved: z.number().int().describe("Rows saved as orders."),
  rows_failed: z.number().int().describe("Rows not saved, each with a reason."),
  rows_waiting: z.number().int().describe("Rows with no result yet (0 once finished, unless the import stopped)."),
  reason: z.string().nullable().describe("Why the import stopped, for refused or failed; otherwise null."),
  created_at: z.string(),
  finished_at: z.string().nullable(),
};

export const importStatusSchema = z.object({
  ...importStatusFields,
  failed_rows: z
    .array(z.object({ row_no: z.number().int(), reason: z.string() }))
    .max(STATUS_LIMITS.failedShown)
    .describe(`The first ${STATUS_LIMITS.failedShown} failed rows, by row number (1 = the first row after the header).`),
  failure_reasons: z
    .array(z.object({ reason: z.string(), rows: z.number().int() }))
    .max(STATUS_LIMITS.reasonsShown)
    .describe(`When more rows failed than are listed: the most common reasons and how many rows each.`),
});
export type ImportStatus = z.infer<typeof importStatusSchema>;

export const importSummarySchema = z.object(importStatusFields);
export type ImportSummary = z.infer<typeof importSummarySchema>;

export const importStatusResultSchema = z.object({
  import: importStatusSchema.nullable().describe("The import asked for, or null when import_id was not given."),
  recent: z
    .array(importSummarySchema)
    .max(STATUS_LIMITS.recent)
    .describe(`With no import_id: the user's ${STATUS_LIMITS.recent} latest imports, newest first.`),
});
export type ImportStatusResult = z.infer<typeof importStatusResultSchema>;
