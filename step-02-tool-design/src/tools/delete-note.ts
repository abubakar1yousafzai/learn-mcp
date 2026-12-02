import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteNote, noteIdSchema } from "../notes/store";

const inputSchema = z.object({ id: noteIdSchema });

const outputSchema = z.object({
  id: z.string().describe("The ID of the note that was deleted."),
  deleted: z.literal(true).describe("Always true: the note is gone."),
});

export function registerDeleteNote(server: McpServer): void {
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
      const existed = await deleteNote(id);
      if (!existed) {
        return {
          isError: true,
          content: [{ type: "text", text: `No note has the ID ${id}, so nothing was deleted. Call list_notes to see the IDs that exist.` }],
        };
      }
      const result = { id, deleted: true as const };
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: result,
      };
    },
  );
}
