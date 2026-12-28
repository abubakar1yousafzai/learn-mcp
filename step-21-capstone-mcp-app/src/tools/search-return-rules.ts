import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { embed } from "../ai/embed";
import { toPgVector } from "../ai/vectors";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { type RuleSearch, searchRules } from "../inventory/rules";
import { aboveThreshold, thresholdFor } from "../inventory/search";
import { rulePassageSchema } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { embeddingError, storageError } from "./errors";
import { line } from "./inventory-inputs";

// Answers "can we send back a damaged carton?" from the company's own return
// rules, citing document and lines, or abstaining when no rule is close
// enough. The model is told to answer only from the passages returned.

const inputSchema = z.object({
  question: line("question", 300).describe("The user's question about returns, in their own words."),
});

const outputSchema = z.object({
  abstained: z.boolean().describe("True when no rule is close enough. Say the rules don't cover it; don't guess."),
  passages: z.array(rulePassageSchema).describe("The closest rules, best first. Cite them as: title, lines first-last."),
});

export const citation = (p: { title: string; first_line: number; last_line: number }): string =>
  `${p.title}, line${p.first_line === p.last_line ? ` ${p.first_line}` : `s ${p.first_line}-${p.last_line}`}`;

export function registerSearchReturnRules(server: McpServer): void {
  server.registerTool(
    "search_return_rules",
    {
      title: "Search return rules",
      description:
        "Search the signed-in user's company return rules by meaning, for questions like \"can we return a damaged " +
        "carton?\" or \"how long do we have to send back the wrong item?\". Answer only from the passages returned and " +
        "cite each as title and lines. If abstained is true, the rules don't cover the question: say so, and don't answer " +
        "from general knowledge.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }, ctx) => {
      const { orgId } = tenantOf(ctx);
      let vector: string;
      let model: string;
      try {
        const embedded = await embed([question]);
        vector = toPgVector(embedded.vectors[0]!);
        model = embedded.model;
      } catch (error) {
        return embeddingError("search_return_rules", error);
      }
      let found: RuleSearch;
      try {
        found = await forTenant(ctx, (db) => searchRules(db, orgId, vector, model), { snapshot: true });
      } catch (error) {
        return storageError("search_return_rules", error);
      }

      const abstain = (text: string) => ({
        content: [{ type: "text" as const, text }],
        structuredContent: { abstained: true, passages: [] },
      });
      if (found.status === "no_rules") return abstain("This company has no return rules yet. A manager can add them with add_return_rules_document.");
      if (found.status === "stale") {
        return abstain(
          "The return rules were indexed with another embedding model, so they can't be searched right now. A manager can " +
            "upload them again with add_return_rules_document.",
        );
      }
      const passages = aboveThreshold(found.hits, thresholdFor(model, "rules")).map((p) => ({ ...p, similarity: Math.round(p.similarity * 1000) / 1000 }));
      if (passages.length === 0) {
        return abstain("No return rule covers that. Tell the user the company's rules don't say; don't answer from general knowledge.");
      }
      const lines = passages.map((p) => `- (${citation(p)}) ${p.content}`);
      return {
        content: [{ type: "text", text: `The closest return rules. Answer only from these, and cite them:\n${lines.join("\n")}` }],
        structuredContent: { abstained: false, passages },
      };
    },
  );
}
