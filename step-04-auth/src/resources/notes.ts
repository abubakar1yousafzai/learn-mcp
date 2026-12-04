import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import { callerOf } from "../auth/caller";
import { getNote, listNotes, noteIdSchema, type Note } from "../notes/store";

// Every note is also a resource at note://<id>. A tool is something the
// model decides to call; a resource is data the user or the app decides to
// attach to the chat. Same notes, different person in control.

// resources/list returns at most this many notes, newest first. The SDK
// builds resources/list from every template's list callback in one go and
// passes no cursor to it, so this list cannot page. Older notes are still
// readable by URI, and list_notes pages through all of them.
const LIST_LIMIT = 50;

// The one place that turns a note ID into its resource URI.
export const noteUri = (id: string) => `note://${id}`;

// What the client attaches: plain Markdown, so a person and the model can
// both read it as it is.
function toMarkdown(note: Note): string {
  return `# ${note.title}\n\nCategory: ${note.category}. Created: ${note.createdAt}.\n\n${note.body}\n`;
}

export function registerNoteResources(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // Lists the newest notes as concrete resources, so a client can show
      // them in its attach menu without knowing any IDs.
      // Only the caller's own notes: the SDK hands this callback the request
      // context, so it knows who is asking.
      list: async (ctx) => {
        const caller = callerOf(ctx);
        let page;
        try {
          page = await listNotes(caller, { limit: LIST_LIMIT });
        } catch (error) {
          throw storeUnavailable("resources/list", error);
        }
        return {
          resources: page.notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `A ${note.category} note from ${note.createdAt.slice(0, 10)}.`,
            mimeType: "text/markdown",
          })),
        };
      },
      // No ID completion from step 4. The SDK calls completion callbacks
      // without the request context, so they can't know whose notes to
      // suggest, and suggesting from everyone's notes would leak other
      // users' note IDs. resources/list above already offers the caller's
      // own notes to attach.
    }),
    {
      title: "Sales note",
      description: "One Stockroom sales note (title, category, date and text) as Markdown.",
      mimeType: "text/markdown",
      // From step 4 each user has their own notes, so no shared cache may
      // keep one. ttlMs 0: a note can be deleted at any moment.
      cacheHint: { cacheScope: "private", ttlMs: 0 },
    },
    async (uri, variables, ctx) => {
      const caller = callerOf(ctx);
      // A template variable can be a list in RFC 6570; ours is always one value.
      const raw = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const parsed = noteIdSchema.safeParse(raw);
      // A malformed ID can never exist, so it gets the same answer as a
      // missing note: -32602 "Resource not found", as the spec requires.
      if (!parsed.success) throw new ResourceNotFoundError(uri.href);

      let note;
      try {
        note = await getNote(caller, parsed.data);
      } catch (error) {
        throw storeUnavailable("resources/read", error);
      }
      // The spec forbids an empty contents array for a missing resource.
      if (note === null) throw new ResourceNotFoundError(uri.href);

      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: toMarkdown(note) }],
      };
    },
  );
}

// KV failed. The details go to the Worker's logs; the client gets a plain
// -32603 Internal Error without internals, the same rule the tools follow.
function storeUnavailable(operation: string, error: unknown): ProtocolError {
  console.error(JSON.stringify({ event: "resource_storage_error", operation, error: String(error) }));
  return new ProtocolError(ProtocolErrorCode.InternalError, "The notes store could not be reached just now. Try again.");
}
