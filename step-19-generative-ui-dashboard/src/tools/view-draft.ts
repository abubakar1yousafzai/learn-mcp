import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { draftResultSchema as outputSchema, type Draft } from "../schemas/draft";
import { userStateFor } from "../state/user-state-client";
import { draftText } from "./draft-text";
import { stateError } from "./errors";

// Shows the signed-in user's draft order, from their UserState Durable
// Object. The same draft in every chat and client, for this user in this
// company only.
export function registerViewDraft(server: McpServer): void {
  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Show the user's draft order: the customer and the products with quantities added so far with add_to_draft. " +
        "It is the user's own draft, kept between chats. No prices: each line is charged the list price in dollars when " +
        "submit_draft saves it. To show it on a screen together with imports, reports or sales, use show_dashboard.",
      inputSchema: z.object({}),
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const { stub, owner } = userStateFor(ctx);
      let draft: Draft | null;
      try {
        draft = await stub.viewDraft(owner);
      } catch (error) {
        return stateError("view_draft", error);
      }
      return { content: [{ type: "text", text: draftText(draft) }], structuredContent: { draft } };
    },
  );
}
