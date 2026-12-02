import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { categorySchema, createNote, noteSchema } from "../notes/store";

const inputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "title must not be empty")
    .max(100, "title must be 100 characters or fewer")
    .describe("A short headline, for example \"Call with Ali at Karachi Foods\"."),
  body: z
    .string()
    .trim()
    .min(1, "body must not be empty")
    .max(2000, "body must be 2,000 characters or fewer")
    .describe("The note itself, in the user's words, for example \"Wants a price list by Friday.\""),
  category: categorySchema
    .default("general")
    .describe("What kind of note this is: a call, a meeting, a follow_up to do, an order, or general. Defaults to general."),
});

export function registerCreateNote(server: McpServer): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new sales note and return it with its new ID. Use this only when the user asks to write down, " +
        "save or remember something as a note. Each call adds another note, so do not call it again to retry " +
        "or to change a note that already exists.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        // Not idempotent: calling it twice saves two notes.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, category }) => {
      const note = await createNote({ title, body, category });
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" with ID ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
