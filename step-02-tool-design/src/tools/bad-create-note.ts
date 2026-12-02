import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote } from "../notes/store";

// ⚠️ A DELIBERATELY BAD tool, kept only to compare with create-note.ts.
// It is NOT registered in server.ts, so no client ever sees it. See
// tool-design-comparison.md for what is wrong with it and why it matters.
//
// The mistakes, on purpose:
// - a vague name ("save": save what? where?)
// - no title, no description, no annotations
// - a loose schema: one optional free-text field, a free-text "type",
//   no limits and no .describe() on anything
// - throws on bad input instead of returning a recoverable error
// - returns a bare "ok" with no ID and no structured content
export function registerBadCreateNote(server: McpServer): void {
  server.registerTool(
    "save",
    {
      inputSchema: z.object({
        data: z.string().optional(),
        type: z.string().optional(),
      }),
    },
    async ({ data, type }) => {
      if (!data) throw new Error("bad input");
      // Squeeze the free text into the real store, guessing at the rest.
      await createNote({
        title: data.slice(0, 100),
        body: data,
        category: type === "call" || type === "meeting" || type === "follow_up" || type === "order" ? type : "general",
      });
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
