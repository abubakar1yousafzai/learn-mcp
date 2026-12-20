import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { embed } from "../ai/embed";
import { forTenant } from "../db/tenant";
import { replaceDocument } from "../policies/replace";
import { splitRules } from "../policies/split";
import { tenantOf } from "../tenant/context";
import { isPlainLine, isPlainText } from "../schemas/plain-text";
import { embeddingError, forbidden, storageError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// Lets a company admin add a policy document, or replace an earlier version
// of it, so search_sales_policy can cite it. Admins only: a policy decides
// what staff may promise customers, so a member can read it but not change it.
//
// Steps, cheapest refusal first:
//   1. The role (from the member table on this very request).
//   2. The schema: an id, a title, and text of at most 20,000 characters.
//   3. Split into one passage per numbered rule; refuse no rules, more than
//      50, or a rule longer than 2,000 characters.
//   4. Embed every passage through the AI binding, OUTSIDE any transaction,
//      so a slow call to Workers AI never holds a database connection, and
//      a failed embedding changes nothing.
//   5. In ONE forTenant transaction: delete the old version (its passages go
//      with it) and insert the new one. All of it or none of it.

const MAX_CHARS = 20_000;
const MAX_RULES = 50;

const inputSchema = z.object({
  document_id: z
    .string({ error: "document_id must be text." })
    .regex(/^[a-z0-9-]{1,40}$/, {
      error: "document_id must be 1 to 40 lower-case letters, digits or dashes, e.g. 'discounts' or 'credit-terms'.",
    })
    .describe("A short id for the document. The same id replaces the earlier version of that document."),
  title: z
    .string({ error: "title must be text." })
    .trim()
    .min(1, { error: "title can't be empty." })
    .max(120, { error: "title can be at most 120 characters." })
    // Step 16: titles are shown in citations: one plain line.
    .refine(isPlainLine, { error: "title must be one line of plain text, with no line breaks, tabs or invisible characters." })
    .describe("The title people will see in citations, e.g. 'Discounts'."),
  text: z
    .string({ error: "text must be text." })
    .min(1, { error: "text can't be empty." })
    .max(MAX_CHARS, {
      error: `The document is too large: text can be at most ${MAX_CHARS.toLocaleString("en-US")} characters. Split it into several documents (one per topic) and add each one.`,
    })
    // Step 16: rules reach the model as passages. Line breaks are fine;
    // invisible characters, which could hide text from the admin who reads
    // the document, are not.
    .refine(isPlainText, { error: "text can't contain invisible or control characters (other than line breaks and tabs)." })
    .describe(
      "The whole document, with one numbered rule per line ('1. ...', '2. ...'). Each numbered rule becomes one " +
        "searchable passage, cited by its line number in this text. Lines that aren't numbered rules are kept out of search.",
    ),
});

const outputSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  file: z.string().describe("The name citations use for this document."),
  passages: z.number().describe("How many rules were stored."),
  lines: z.array(z.number()).describe("The line number of each rule, as citations will give it."),
  replaced: z.boolean().describe("true when an earlier version of this document was replaced."),
  model: z.string().describe("The embeddings model used."),
});

export function registerAddPolicyDocument(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Admins only. Adds a sales policy document for the user's company, or replaces the earlier version with the " +
        "same document_id: the old rules are removed and only the new ones can be found. The text must have one " +
        "numbered rule per line ('1. ...'); each rule becomes a passage that search_sales_policy can find and cite. " +
        "At most 20,000 characters and 50 rules. Confirm with the user before replacing an existing document.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // Not read-only. Destructive: it replaces the earlier version, whose
      // rules are gone afterwards. Idempotent: the same call twice leaves the
      // same document. Closed world: only this company's own database.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ document_id, title, text }, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "add_policy_document");
      if (limited) return limited;

      const { orgId, userId, role } = tenantOf(ctx);
      if (role !== "admin") return forbidden("add or replace policy documents");

      let passages: ReturnType<typeof splitRules>["passages"];
      try {
        passages = splitRules(text).passages;
      } catch (error) {
        // splitRules throws only for a rule that is too long.
        return toolError(`The document is too large: ${error instanceof Error ? error.message : "a rule is too long"}`);
      }
      if (passages.length === 0) {
        return toolError(
          "The document has no numbered rules, so there is nothing to search. Put one rule per line, numbered " +
            "'1. ...', '2. ...', and send it again.",
        );
      }
      if (passages.length > MAX_RULES) {
        return toolError(
          `The document is too large: it has ${passages.length} numbered rules, and one document can have at most ` +
            `${MAX_RULES}. Split it into several documents (one per topic) and add each one.`,
        );
      }

      let model: string;
      let vectors: number[][];
      try {
        ({ model, vectors } = await embed(passages.map((passage) => passage.content)));
      } catch (error) {
        return embeddingError("add_policy_document", error);
      }

      const file = `${document_id}.md`;
      let replaced: boolean;
      try {
        ({ replaced } = await forTenant(ctx, (db) =>
          replaceDocument(db, orgId, { documentId: document_id, title, file, passages, vectors, model, updatedBy: userId }),
        ));
      } catch (error) {
        // The transaction rolled back: the earlier version, if any, is intact.
        return storageError("add_policy_document", error, "Nothing was changed; the same call can be sent again.");
      }

      const lines = passages.map((passage) => passage.line);
      return {
        content: [
          {
            type: "text",
            text:
              `${replaced ? "Replaced" : "Added"} "${title}" (${file}): ${passages.length} rule(s), on lines ${lines.join(", ")}. ` +
              "search_sales_policy can find and cite them now.",
          },
        ],
        structuredContent: { document_id, title, file, passages: passages.length, lines, replaced, model },
      };
    },
  );
}
