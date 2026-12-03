import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// What the server needs from the handler that hosts it. Passed in (rather
// than imported) so this file never depends on index.ts.
export type ServerHooks = {
  // Called after a note is created or deleted, so clients listening for
  // list changes know to fetch resources/list again.
  onNotesChanged: () => void;
};

// Builds a brand-new MCP server. createMcpHandler calls this once per request,
// so nothing from one request (or one user) can leak into the next. The notes
// themselves live in Workers KV (see src/notes/store.ts), not in this server.
export function createServer(hooks: ServerHooks): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "1.0.0",
  });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, hooks.onNotesChanged);
  registerDeleteNote(server, hooks.onNotesChanged);

  registerNoteResources(server);
  registerSummarizeNotes(server);

  return server;
}
