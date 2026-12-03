import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTE_CATEGORIES, categorySchema } from "../notes/store";

// A prompt is a message template the USER picks (often from a slash menu).
// It does nothing by itself: it only writes the request that starts the
// chat, and the model then does the work with the notes tools and resources.

// Prompt arguments travel as strings. An enum of strings keeps the choice
// to values the server understands, and clients can offer them as a list.
// The argument is called "tag" for the person picking it; its values are the
// note categories.
const argsSchema = z.object({
  tag: categorySchema
    .optional()
    .describe(`Only summarize notes of this kind: ${NOTE_CATEGORIES.join(", ")}. Leave empty for all notes.`),
});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function registerSummarizeNotes(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize this week's sales notes into highlights, follow-ups and orders. Optionally only one kind of note.",
      argsSchema,
    },
    ({ tag }) => {
      // The start of the week is fixed when the prompt is picked, so the
      // model does not have to guess what "this week" means.
      const since = new Date(Date.now() - WEEK_MS).toISOString().slice(0, 10);
      const which = tag === undefined ? "my sales notes" : `my "${tag}" sales notes`;
      const listCall =
        tag === undefined ? "Call list_notes" : `Call list_notes with category "${tag}"`;

      const text = [
        `Summarize ${which} from the last 7 days (created on or after ${since}).`,
        "",
        "How to do it:",
        `1. ${listCall}. Notes come newest first; follow nextCursor only while the notes are still on or after ${since}.`,
        "2. Read the full text of each of those notes. If the note is already attached as a note:// resource, use that; otherwise call get_note with its ID.",
        "3. Do not create, change or delete any note. This is a read-only task.",
        "",
        "Then reply with:",
        "- Highlights: the most important things that happened, in a few bullets.",
        "- Follow-ups: what someone still has to do, with the customer and any date mentioned.",
        "- Orders: any order, quantity or price mentioned.",
        "After each bullet, put the note ID it came from in brackets, so I can check it.",
        "If there are no notes in that period, say so in one line and stop.",
      ].join("\n");

      return {
        description: `Summary of ${which} since ${since}`,
        messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
      };
    },
  );
}
