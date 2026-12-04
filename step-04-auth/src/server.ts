import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

// What the server needs from the handler that hosts it. Passed in (rather
// than imported) so this file never depends on handler.ts.
export type ServerHooks = {
  // Called after a note is created or deleted, so clients listening for
  // list changes know to fetch resources/list again.
  onNotesChanged: () => void;
  // Called after one note is deleted, with its note:// URI, so a client that
  // subscribed to that note learns it is gone. Notes can't be edited, so a
  // delete is the only change to one note.
  onNoteDeleted: (uri: string) => void;
};

// Builds a brand-new MCP server. createMcpHandler calls this once per request,
// so nothing from one request (or one user) can leak into the next. The notes
// themselves live in Workers KV (see src/notes/store.ts), not in this server.
export function createServer(hooks: ServerHooks): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "1.0.0",
    },
    {
      // subscribe: true lets a client listen for changes to one note's URI
      // (resourceSubscriptions in subscriptions/listen). Without it the
      // server drops those subscriptions. The SDK adds listChanged itself.
      capabilities: { resources: { subscribe: true, listChanged: true } },
    },
  );

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, hooks.onNotesChanged);
  registerDeleteNote(server, hooks);
  registerListCompanyMembers(server);

  registerNoteResources(server);
  registerSummarizeNotes(server);

  return server;
}
