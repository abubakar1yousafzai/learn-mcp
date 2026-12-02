import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { categorySchema, listNotes, noteSummarySchema } from "../notes/store";

const inputSchema = z.object({
  category: categorySchema
    .optional()
    .describe("Only return notes of this kind. Leave it out to list every kind."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("How many notes to return, 1 to 50. Defaults to 10."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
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
        "List the sales notes saved so far, newest first, with each note's ID, title, category and creation time " +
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
    async ({ category, limit, cursor }) => {
      const result = await listNotes({ category, limit, cursor });
      const lines = result.notes.map((n) => `- ${n.title} [${n.category}] (${n.id})`);
      const header = result.notes.length === 0 ? "No notes found." : `Found ${result.notes.length} note(s):`;
      const more = result.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "";
      return {
        content: [{ type: "text", text: [header, ...lines].join("\n") + more }],
        structuredContent: result,
      };
    },
  );
}
