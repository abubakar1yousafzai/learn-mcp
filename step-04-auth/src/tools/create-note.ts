import type { McpServer } from "@modelcontextprotocol/server";
import { callerOf } from "../auth/caller";
import { z } from "zod";
import { categorySchema, createNote, noteSchema } from "../notes/store";
import { storageError } from "./errors";

const inputSchema = z.object({
  title: z
    .string({ error: "title is required: a short headline for the note." })
    .trim()
    .min(1, "title must not be empty")
    .max(100, "title must be 100 characters or fewer")
    .describe("A short headline, for example \"Call with Ali at Karachi Foods\"."),
  body: z
    .string({ error: "body is required: the text of the note." })
    .trim()
    .min(1, "body must not be empty")
    .max(2000, "body must be 2,000 characters or fewer")
    .describe("The note itself, in the user's words, for example \"Wants a price list by Friday.\""),
  category: categorySchema
    .default("general")
    // The enum's own message lists the allowed values, so the model can pick one.
    .describe("What kind of note this is: a call, a meeting, a follow_up to do, an order, or general. Defaults to general."),
});

export function registerCreateNote(server: McpServer, onNotesChanged: () => void): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new sales note for the signed-in user and return it with its new ID. Use this only when the user asks to write down, " +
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
    async ({ title, body, category }, ctx) => {
      // Whose note this is comes from the verified token, never from the arguments.
      const caller = callerOf(ctx);
      let note;
      try {
        note = await createNote(caller, { title, body, category });
      } catch (error) {
        // The write may or may not have landed, and a blind retry could save
        // the note twice, so the model checks first.
        return storageError(
          "create_note",
          error,
          "The note may or may not have been saved. Call list_notes first, and only call create_note again if the note is not there.",
        );
      }
      // Only after the note is saved: the resource list really has changed.
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" with ID ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
