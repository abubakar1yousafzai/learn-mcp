import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { embed } from "../ai/embed";
import { toPgVector } from "../ai/vectors";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { replaceRulesDocument, ruleDocumentExists, type SplitRules, splitRules } from "../inventory/rules";
import { isPlainText } from "../schemas/plain-text";
import { tenantOf } from "../tenant/context";
import { confirm, confirmationTokenField } from "./confirm";
import { embeddingError, forbidden, storageError, toolError } from "./errors";
import { line } from "./inventory-inputs";
import { checkWriteLimit } from "./write-limit";

// Managers upload (or replace) a return-rules document. It is split into one
// passage per numbered rule, each embedded, and stored in one transaction.
// Replacing an existing document deletes its old rules, so the user confirms
// that by typing the document's id; a new document needs no confirmation.

const inputSchema = z.object({
  document_id: z
    .string({ error: "document_id must be a short id like returns or supplier-returns." })
    .max(40, { error: "document_id can be at most 40 characters." })
    .regex(/^[a-z0-9-]{1,40}$/, { error: "document_id must be lower-case letters, digits and dashes, like returns." })
    .describe("A short id for the document, e.g. returns. The same id replaces that document."),
  title: line("title", 120).describe("The document's title, used in citations, e.g. Customer returns."),
  text: z
    .string({ error: "text must be the document's text." })
    .min(1, { error: "text can't be empty." })
    .max(50_000, { error: "text can be at most 50,000 characters." })
    .refine(isPlainText, { error: "text must be plain text, with no invisible characters." })
    .describe("The whole document. Each rule on its own line starting with a number: \"1. ...\". Other lines are kept as context only."),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  document_id: z.string(),
  version: z.number().int(),
  replaced: z.boolean(),
  rules: z.number().int().describe("How many numbered rules were found and indexed."),
});

export function registerAddReturnRulesDocument(server: McpServer): void {
  server.registerTool(
    "add_return_rules_document",
    {
      title: "Add return rules",
      description:
        "Upload the signed-in user's company return rules so search_return_rules can answer from them. Each rule must " +
        "be on its own numbered line (\"1. ...\"). Sending the same document_id replaces that document and its old " +
        "rules; the user must then confirm by typing the document_id. Managers only: for staff it returns a permission " +
        "error, so do not retry it.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.admin),
      // Replacing deletes the old rules (destructive); the same text twice
      // gives the same rules.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ document_id, title, text, confirmation_token }, ctx) => {
      const limited = await checkWriteLimit(ctx, "add_return_rules_document");
      if (limited) return limited;
      const { orgId, userId, role } = tenantOf(ctx);
      if (role !== "manager") return forbidden("add return rules");

      let split: SplitRules;
      try {
        split = splitRules(text);
      } catch (error) {
        return toolError(`${(error as Error).message} Nothing was saved.`);
      }
      if (split.passages.length === 0) {
        return toolError("No numbered rules found. Put each rule on its own line starting with a number, like \"1. Returns within 14 days.\" Nothing was saved.");
      }

      let exists: boolean;
      try {
        exists = await forTenant(ctx, (db) => ruleDocumentExists(db, orgId, document_id));
      } catch (error) {
        return storageError("add_return_rules_document", error);
      }
      if (exists) {
        const outcome = await confirm(
          ctx,
          {
            tool: "add_return_rules_document",
            // The text itself is bound through its length and rule count:
            // the sealed state stays small, and a changed document changes them.
            args: { document_id, title, chars: text.length, rules: split.passages.length },
            summary: `Replace the return rules "${document_id}" with this version of ${split.passages.length} rule(s). The old rules are deleted.`,
            phrase: document_id,
            phraseLabel: "the document id",
          },
          confirmation_token,
        );
        if (!outcome.confirmed) return outcome.result;
      }

      let vectors: string[];
      let model: string;
      try {
        const embedded = await embed(split.passages.map((p) => p.content));
        vectors = embedded.vectors.map(toPgVector);
        model = embedded.model;
      } catch (error) {
        return embeddingError("add_return_rules_document", error);
      }

      let saved: { version: number; replaced: boolean };
      try {
        saved = await forTenant(ctx, (db) => replaceRulesDocument(db, orgId, userId, { documentId: document_id, title, passages: split.passages, vectors, model }));
      } catch (error) {
        return storageError("add_return_rules_document", error);
      }
      return {
        content: [{ type: "text", text: `${saved.replaced ? "Replaced" : "Added"} "${title}" (${document_id}, version ${saved.version}): ${split.passages.length} rule(s) indexed.` }],
        structuredContent: { document_id, version: saved.version, replaced: saved.replaced, rules: split.passages.length },
      };
    },
  );
}
