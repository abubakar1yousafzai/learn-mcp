import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { draftResultSchema as outputSchema } from "../schemas/draft";
import { userStateFor } from "../state/user-state-client";
import { stateError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// Throws away the user's draft order. Orders already saved are not touched.
export function registerClearDraft(server: McpServer): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Delete the user's draft order and everything in it. Use it only when the user asks to discard or start over; " +
        "it can't be undone. Orders already saved are not affected.",
      inputSchema: z.object({}),
      outputSchema,
      // The token must carry stockroom:write (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.write),
      // Deletes the draft (destructive). Again, there is nothing left to
      // delete (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "clear_draft");
      if (limited) return limited;

      const { stub, owner } = userStateFor(ctx);
      let had: boolean;
      try {
        had = await stub.clearDraft(owner);
      } catch (error) {
        return stateError("clear_draft", error);
      }
      const text = had ? "The draft order was cleared." : "There was no draft order to clear.";
      return { content: [{ type: "text", text }], structuredContent: { draft: null } };
    },
  );
}
