import type { ServerContext } from "@modelcontextprotocol/server";
import { clientDeclares } from "../extensions/client";
import { TASKS_EXTENSION_ID } from "../schemas/tasks";

// Did the client declare the Tasks extension on THIS request? A server must
// never answer with a task to a client that didn't, so every task-shaped
// answer starts with this check. How a client declares an extension, and
// where the SDK puts it, is in src/extensions/client.ts (shared with Events
// since step 15).
export function clientSupportsTasks(ctx: ServerContext): boolean {
  return clientDeclares(ctx, TASKS_EXTENSION_ID);
}
