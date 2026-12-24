// How a widget calls this server and talks to the model, in one place.
//
// A call goes through the host with the user's own connection
// (app.callServerTool), so the server scopes it to the user's company exactly
// as for the model's call. A widget never sends a company or a user.

import type { App } from "@modelcontextprotocol/ext-apps";
import type { z } from "zod";
import { resultText } from "./use-tool-app";

/** Some hosts can't call tools for a widget; then the chat has to. */
export const canCallTools = (app: App | null): boolean => Boolean(app?.getHostCapabilities()?.serverTools);

/** Calls a read tool and checks the answer's shape. Never throws. */
export async function readTool<T>(
  app: App,
  name: string,
  args: Record<string, unknown>,
  schema: z.ZodType<T>,
  failed: string,
): Promise<{ data: T } | { error: string }> {
  try {
    const response = await app.callServerTool({ name, arguments: args });
    if (response.isError) return { error: resultText(response) || failed };
    const parsed = schema.safeParse(response.structuredContent);
    return parsed.success ? { data: parsed.data } : { error: `${failed} The answer came in a shape this screen doesn't know.` };
  } catch (failure) {
    return { error: failure instanceof Error ? failure.message : failed };
  }
}

/**
 * Tells the model what the user now sees, without a chat message, so a
 * follow-up question makes sense. A nice-to-have: skipped if the host can't.
 */
export async function tellModel(app: App, text: string): Promise<void> {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  await app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => undefined);
}
