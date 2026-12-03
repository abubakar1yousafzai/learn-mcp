import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. We pass a factory (not a server),
// and the handler calls it on every request, so this holds no request data.
// "/mcp" is already the default route; we spell it out so readers see it.
//
// The factory hands each new server a way to say "the notes changed". It
// publishes notifications/resources/list_changed on the handler's event bus,
// which delivers it to every subscriptions/listen stream open on this
// handler that asked for resource list changes. The arrow function only
// runs later, during a request, so `handler` exists by then.
//
// It lives in its own file (not index.ts) so tests can import it and check
// that creating or deleting a note calls notify.
//
// onNoteDeleted publishes notifications/resources/updated for one URI. It
// reaches only listen streams that asked for that URI in
// resourceSubscriptions, on this same isolate.
export const handler = createMcpHandler(
  () =>
    createServer({
      onNotesChanged: () => handler.notify.resourcesChanged(),
      onNoteDeleted: (uri) => handler.notify.resourceUpdated(uri),
    }),
  { route: "/mcp" },
);
