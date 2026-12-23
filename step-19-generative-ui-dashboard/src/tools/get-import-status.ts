import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { importStatus, recentImports } from "../imports/store";
import {
  type ImportStatus,
  type ImportStatusResult,
  type ImportSummary,
  importStatusResultSchema as outputSchema,
  STATUS_LIMITS,
} from "../schemas/imports";
import { storageError, toolError } from "./errors";

// Follows a bulk import (step 12): how many rows were saved, which failed and
// why, and whether it is finished. Only the signed-in user's own imports in
// their company. Kept small: at most 10 failed rows listed, then the most
// common reasons with counts.

const inputSchema = z.object({
  import_id: z
    .uuid({ error: "import_id must be the id bulk_import_orders returned, like 0b9c6d1e-...." })
    .optional()
    .describe("The import_id bulk_import_orders returned. Leave it out to list the user's latest imports."),
});

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function importLine(s: ImportSummary): string {
  const state = s.finished ? `${s.status}` : `${s.status}, ${plural(s.rows_waiting, "row")} still waiting`;
  return `${s.import_id} (${state}): ${s.rows_saved} of ${s.total_rows} saved, ${s.rows_failed} failed.`;
}

function statusText(s: ImportStatus): string {
  const lines = [`Import ${importLine(s)}`];
  if (s.reason) lines.push(`Stopped: ${s.reason}`);
  if (!s.finished) lines.push("Still running: check again in a little while.");
  if (s.failed_rows.length > 0) {
    lines.push("Failed rows (row 1 is the first row after the header):");
    for (const row of s.failed_rows) lines.push(`- row ${row.row_no}: ${row.reason}`);
  }
  const more = s.rows_failed - s.failed_rows.length;
  if (more > 0) {
    lines.push(`...and ${plural(more, "more failed row")}. Most common reasons:`);
    for (const r of s.failure_reasons) lines.push(`- ${plural(r.rows, "row")}: ${r.reason}`);
  }
  return lines.join("\n");
}

export function registerGetImportStatus(server: McpServer): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Get import status",
      description:
        "Check a bulk import started with bulk_import_orders: rows saved, rows failed with their reasons, and whether " +
        "it is finished. Give the import_id it returned; without one, it lists the user's " +
        `${STATUS_LIMITS.recent} latest imports. Only the user's own imports. While an import is queued or running, ` +
        "call it again later rather than starting the import again. Failed rows can be fixed and imported again as a " +
        "new, smaller CSV. To show the latest imports on a screen together with the draft, reports or sales, use show_dashboard.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }, ctx) => {
      if (import_id === undefined) {
        let recent: ImportSummary[];
        try {
          recent = await recentImports(ctx);
        } catch (error) {
          return storageError("get_import_status", error);
        }
        const result: ImportStatusResult = { import: null, recent };
        const text =
          recent.length === 0
            ? "You have no imports yet. Start one with bulk_import_orders."
            : [`Your ${plural(recent.length, "latest import")}, newest first:`, ...recent.map((s) => `- ${importLine(s)}`)].join("\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      }

      let found: ImportStatus | undefined;
      try {
        found = await importStatus(ctx, import_id);
      } catch (error) {
        return storageError("get_import_status", error);
      }
      // The same answer for another user's import, another company's, and an
      // id that never existed, so nothing is revealed about either.
      if (!found) {
        return toolError(
          `No import ${import_id} was found among your imports. Call get_import_status with no import_id to list them.`,
        );
      }
      const result: ImportStatusResult = { import: found, recent: [] };
      return { content: [{ type: "text", text: statusText(found) }], structuredContent: result };
    },
  );
}
