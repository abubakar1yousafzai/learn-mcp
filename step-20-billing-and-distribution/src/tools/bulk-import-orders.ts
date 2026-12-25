import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { parseImportCsv } from "../imports/csv";
import { importMessages, sendImportMessages } from "../imports/queue";
import { markImportFailed, recordImport } from "../imports/store";
import { errorForLog } from "../db/log-error";
import { IMPORT_COLUMNS, IMPORT_LIMITS, type ImportStarted, importStartedSchema as outputSchema } from "../schemas/imports";
import { tenantOf } from "../tenant/context";
import { loadPlan } from "../billing/plan-check";
import { confirmationTokenField } from "./confirm";
import { forbidden, storageError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// Starts a bulk import of orders from CSV text, and answers at once.
//
// The work is too big for one tool call (up to 1,000 orders, each its own
// checks and inserts), so this tool only checks the file's size and header,
// records the import in Neon, and puts the rows on the order-imports queue in
// messages of 50. The Worker's queue consumer writes the orders in the
// background, row by row, and records what happened to each.
//
// Admins only: one call can create up to 1,000 orders. The consumer checks
// the role again before writing, because the import may run after the user
// was demoted or removed.

const header = IMPORT_COLUMNS.join(",");

const inputSchema = z.object({
  csv: z
    .string({ error: "csv must be the CSV file's text." })
    .min(1, { error: "csv can't be empty." })
    .max(IMPORT_LIMITS.maxBytes, {
      error: `csv can be at most ${IMPORT_LIMITS.maxBytes.toLocaleString("en-US")} characters. Split the file.`,
    })
    .describe(
      `The CSV text. First line exactly: ${header}. Then one order of one product per row, ` +
        `at most ${IMPORT_LIMITS.maxRows} rows: customer_id and product_id from get_sales_summary, quantity 1 to 1000, ` +
        "order_date as YYYY-MM-DD or empty for today (UTC). Example row: 3,10,12,2026-12-01",
    ),
  // Step 20: a large file can use a large share of a small plan's monthly
  // credits. The plan check (src/billing/plan-check.ts) then asks the user
  // first; clients without elicitation confirm with this token.
  confirmation_token: confirmationTokenField,
});

export function registerBulkImportOrders(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders",
      description:
        `Import many orders at once from CSV text, for the user's company. Header: ${header}; each row is one order of ` +
        `one product, at most ${IMPORT_LIMITS.maxRows} rows. It returns an import_id right away and writes the orders in ` +
        "the background; follow it with get_import_status. Rows that can't be saved (an unknown customer or product, " +
        "a bad quantity or date) are reported as failed with a reason, and the other rows are still saved. Only " +
        "company admins may use this; for anyone else it returns a permission error, so do not retry it. Every call " +
        "starts a new import, so never call it twice for the same file: if the call fails without a clear answer, " +
        "check get_import_status before trying again. For one order, use create_order instead.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // Writes (not read only), but only adds orders, never changes or
      // removes any (not destructive). The same file twice is two imports and
      // two sets of orders (not idempotent). Only this company's data (not
      // open world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }, ctx) => {
      // One import counts as one write in the per-user limit
      // (src/tools/write-limit.ts), however many rows it has.
      const limited = await checkWriteLimit(ctx, "bulk_import_orders");
      if (limited) return limited;

      // The role was read from the member table for this request.
      if (tenantOf(ctx).role !== "admin") return forbidden("import orders in bulk");

      const parsed = parseImportCsv(csv);
      if (!parsed.ok) return toolError(`Nothing was imported. ${parsed.error}`);

      const importId = crypto.randomUUID();
      // Step 20: the plan it starts on, so the consumer can stop if the
      // subscription is cancelled while the rows wait. Already cached by the
      // plan check that let this call through.
      const messages = importMessages(ctx, importId, parsed.rows, (await loadPlan(ctx)).effective);

      // Recorded first, so the consumer always finds the import its messages name.
      try {
        await recordImport(ctx, importId, parsed.rows.length, messages.length);
      } catch (error) {
        return storageError("bulk_import_orders", error, "Nothing was imported, so the same call is safe to make once more.");
      }

      try {
        await sendImportMessages(messages);
      } catch (error) {
        // sendBatch is one request: no message was queued, so no order will
        // be written. Say so in the record, so get_import_status doesn't show
        // an import waiting forever.
        console.error(JSON.stringify({ event: "import_queue_error", importId, error: errorForLog(error) }));
        await markImportFailed(ctx, importId, "The rows could not be queued. Nothing was imported.").catch((markError) =>
          console.error(JSON.stringify({ event: "import_mark_failed_error", importId, error: errorForLog(markError) })),
        );
        return toolError(
          "The import queue could not be reached just now, and nothing was imported. Try the same call once more. " +
            "If it fails again, tell the user imports are having trouble.",
        );
      }

      const started: ImportStarted = { import_id: importId, rows: parsed.rows.length, batches: messages.length, status: "queued" };
      return {
        content: [
          {
            type: "text",
            text:
              `Import ${importId} is queued: ${started.rows} row${started.rows === 1 ? "" : "s"} in ${started.batches} ` +
              `batch${started.batches === 1 ? "" : "es"}. The orders are written in the background; check on it with ` +
              "get_import_status.",
          },
        ],
        structuredContent: started,
      };
    },
  );
}
