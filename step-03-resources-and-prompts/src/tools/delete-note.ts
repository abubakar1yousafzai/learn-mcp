import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteNote, noteIdSchema } from "../notes/store";
import { noteUri } from "../resources/notes";
import type { ServerHooks } from "../server";
import { storageError, toolError } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });

const outputSchema = z.object({
  id: z.string().describe("The ID of the note that was deleted."),
  deleted: z.literal(true).describe("Always true: the note is gone."),
});

export function registerDeleteNote(server: McpServer, hooks: ServerHooks): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one sales note by its ID. This cannot be undone. Use this only when the user " +
        "clearly asks to delete or remove a specific note. If you do not have the ID, call list_notes first.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // Destructive: the note cannot be brought back, so hosts should confirm.
        destructiveHint: true,
        // Deleting the same ID twice leaves the same end state.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let existed;
      try {
        existed = await deleteNote(id);
      } catch (error) {
        // Deleting is idempotent, so a plain retry is safe.
        return storageError("delete_note", error);
      }
      if (!existed) {
        return toolError(
          `No note has the ID ${id}, so nothing was deleted. It may already be gone. ` +
            "Call list_notes to see the IDs that exist.",
        );
      }
      // Only when a note was really removed: a miss changes nothing. The
      // list lost a note, and that one note's resource is gone.
      hooks.onNotesChanged();
      hooks.onNoteDeleted(noteUri(id));
      const result = { id, deleted: true as const };
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: result,
      };
    },
  );
}
