import type { McpServer } from "@modelcontextprotocol/server";
import { callerOf } from "../auth/caller";
import { z } from "zod";
import { getNote, noteIdSchema, noteSchema } from "../notes/store";
import { storageError, toolError } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });

export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Return one sales note in full (title, body, category, creation time) by its ID. " +
        "Use this when the user wants to read or quote a specific note. " +
        "If you do not have the ID, call list_notes first to find it.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      const caller = callerOf(ctx);
      let note;
      try {
        note = await getNote(caller, id);
      } catch (error) {
        return storageError("get_note", error);
      }
      if (!note) {
        // A recoverable error: it tells the model what to try next.
        return toolError(`You have no note with the ID ${id}. It may have been deleted, or belong to someone else. Call list_notes to see your note IDs.`);
      }
      return {
        content: [{ type: "text", text: `${note.title} [${note.category}], created ${note.createdAt}\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );
}
