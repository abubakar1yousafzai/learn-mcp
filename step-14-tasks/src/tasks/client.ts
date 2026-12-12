import { CLIENT_CAPABILITIES_META_KEY, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { TASKS_EXTENSION_ID } from "../schemas/tasks";

// Did the client declare the Tasks extension on THIS request? On the
// 2026-07-28 spec there is no session to remember it in: a client sends its
// capabilities in every request's _meta, under
// io.modelcontextprotocol/clientCapabilities, and declares Tasks with
//   extensions: { "io.modelcontextprotocol/tasks": {} }
// A server must never answer with a task to a client that didn't, so every
// task-shaped answer starts with this check.

// Only the part we read; everything else in the capabilities is let through.
const declaredSchema = z.object({
  extensions: z.record(z.string(), z.unknown()).optional(),
});

// Where to find them: the SDK lifts the reserved envelope keys (protocol
// version, client info, client capabilities) out of _meta before the
// handler runs, and hands them over as ctx.mcpReq.envelope, under the same
// key names. _meta is only a fallback, in case a later SDK stops lifting.
export function clientSupportsTasks(ctx: ServerContext): boolean {
  for (const source of [ctx.mcpReq.envelope, ctx.mcpReq._meta] as unknown[]) {
    if (typeof source !== "object" || source === null) continue;
    const parsed = declaredSchema.safeParse((source as Record<string, unknown>)[CLIENT_CAPABILITIES_META_KEY]);
    if (parsed.success && parsed.data.extensions?.[TASKS_EXTENSION_ID] !== undefined) return true;
  }
  return false;
}
