import type { McpServer } from "@modelcontextprotocol/server";
import { callerOf } from "../auth/caller";
import { z } from "zod";
import { categorySchema, listNotes, noteSummarySchema } from "../notes/store";
import { storageError } from "./errors";

const inputSchema = z.object({
  category: categorySchema
    .optional()
    .describe("Only return notes of this kind. Leave it out to list every kind."),
  limit: z
    .number({ error: "limit must be a number from 1 to 50." })
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit can be at most 50. To see more notes, call list_notes again with the nextCursor it returns.")
    .default(10)
    .describe("How many notes to return, 1 to 50. Defaults to 10."),
  cursor: z
    .string()
    .min(1, "cursor must not be empty. Leave it out to get the first page.")
    .max(1024, "cursor is too long to be one list_notes returned. Leave it out to get the first page.")
    .optional()
    .describe("The nextCursor from a previous list_notes call, to get the next page. Leave it out for the first page."),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("Notes on this page, newest first, without their body text."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get more notes. Null when there are no more."),
});

export function registerListNotes(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the signed-in user's own sales notes, newest first, with each note's ID, title, category and creation time " +
        "(not the full text). Use this when the user wants to see, browse or count their notes, or when you need " +
        "a note's ID and do not have it. To read one note in full, use get_note with its ID.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, limit, cursor }, ctx) => {
      const caller = callerOf(ctx);
      let result;
      try {
        result = await listNotes(caller, { category, limit, cursor });
      } catch (error) {
        // KV rejects a cursor that is made up, mistyped or too old. That is
        // the likeliest cause when one was passed, and starting over fixes it.
        if (cursor !== undefined) {
          return storageError(
            "list_notes",
            error,
            "If you passed a cursor, it may be invalid or expired: call list_notes again without cursor to start from the newest notes.",
          );
        }
        return storageError("list_notes", error);
      }
      const lines = result.notes.map((n) => `- ${n.title} [${n.category}] (${n.id})`);
      let header = `Found ${result.notes.length} note(s):`;
      if (result.notes.length === 0) {
        // An empty page is not an error, but the model should know why it is
        // empty and what it can do next.
        header = category
          ? `No ${category} notes on this page.`
          : "No notes saved yet. Use create_note when the user wants to save one.";
      }
      const more = result.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "";
      return {
        content: [{ type: "text", text: [header, ...lines].join("\n") + more }],
        structuredContent: result,
      };
    },
  );
}
