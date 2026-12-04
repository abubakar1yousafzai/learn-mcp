import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Caller } from "../auth/caller";

// Every read and write goes to the NOTES KV namespace, never to a variable in
// this file. Cloudflare runs many copies of the Worker at once and can stop
// any of them between two calls, so memory is not a place to keep notes.

// The kinds of note a Stockroom sales rep writes. An enum (not free text)
// means the model can only pick a value the server understands.
export const NOTE_CATEGORIES = ["call", "meeting", "follow_up", "order", "general"] as const;
export const categorySchema = z.enum(NOTE_CATEGORIES);

// IDs look like "note_" + 13 digits + 8 hex characters. The digits put the
// newest note first in KV's alphabetical listing (see newNoteId below).
export const noteIdSchema = z
  .string({ error: "id is required: pass a note ID. Use list_notes to find one." })
  .trim()
  .regex(/^note_\d{13}[0-9a-f]{8}$/, "Not a note ID. IDs look like note_8234567890123a1b2c3d4. Use list_notes to find one.")
  .describe("The note's ID exactly as list_notes or create_note returned it, for example \"note_8234567890123a1b2c3d4\".");

export const noteSchema = z.object({
  id: noteIdSchema,
  title: z.string().describe("A short headline for the note."),
  body: z.string().describe("The full text of the note."),
  category: categorySchema.describe("What kind of note this is."),
  createdAt: z.string().describe("When the note was created, ISO 8601 in UTC."),
});
export type Note = z.infer<typeof noteSchema>;

// What list_notes returns per note: no body, so a long list stays small.
export const noteSummarySchema = noteSchema.omit({ body: true });
export type NoteSummary = z.infer<typeof noteSummarySchema>;

// Whose notes. From step 4 every note belongs to one user in one company,
// and both IDs come from the verified caller (src/auth/caller.ts), never from
// tool input. Passing it to every function below means no store call can
// forget which user it is working for.
export type NoteOwner = Pick<Caller, "orgId" | "userId">;

// Every key starts with the company, then the user:
//   org:<orgId>:user:<userId>:note:<noteId>
// Listing uses this prefix, so one user's list can never include another
// user's keys, and a note ID on its own (note_...) only ever finds a note
// under the caller's own prefix.
const prefixFor = (owner: NoteOwner) => `org:${owner.orgId}:user:${owner.userId}:note:`;
const keyFor = (owner: NoteOwner, id: string) => `${prefixFor(owner)}${id}`;

// KV lists keys in alphabetical order. Counting down from a far-future
// number makes newer notes sort first, so list_notes shows recent notes
// without reading every note to sort them.
const MAX_TIMESTAMP = 9_999_999_999_999;
function newNoteId(now: Date): string {
  const countdown = String(MAX_TIMESTAMP - now.getTime()).padStart(13, "0");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return `note_${countdown}${random}`;
}

export async function createNote(owner: NoteOwner, input: Pick<Note, "title" | "body" | "category">): Promise<Note> {
  const now = new Date();
  const note: Note = { id: newNoteId(now), ...input, createdAt: now.toISOString() };
  const summary: NoteSummary = { id: note.id, title: note.title, category: note.category, createdAt: note.createdAt };
  // The summary rides along as KV metadata, so listing needs no extra reads.
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(keyFor(owner, id), "json");
  return raw === null ? null : noteSchema.parse(raw);
}

// Returns false if there was nothing to delete, so the tool can say so.
export async function deleteNote(owner: NoteOwner, id: string): Promise<boolean> {
  const key = keyFor(owner, id);
  if ((await env.NOTES.get(key)) === null) return false;
  await env.NOTES.delete(key);
  return true;
}

export async function listNotes(owner: NoteOwner, options: {
  limit: number;
  cursor?: string;
  category?: z.infer<typeof categorySchema>;
}): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await env.NOTES.list<NoteSummary>({
    prefix: prefixFor(owner),
    limit: options.limit,
    cursor: options.cursor,
  });
  const notes = page.keys
    .map((key) => key.metadata)
    .filter((meta): meta is NoteSummary => meta !== undefined)
    // The category filter runs on this page only, so a filtered page can
    // hold fewer notes than the limit while more pages still exist.
    .filter((meta) => options.category === undefined || meta.category === options.category);
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
