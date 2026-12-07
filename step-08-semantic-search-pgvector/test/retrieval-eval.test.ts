// The retrieval question set, in CI (book lesson 19.16). The same twelve
// questions as `npm run eval:retrieval`, scored the same way (evals/score.ts),
// but end to end through the Worker with the test embedder: the policies
// are loaded with add_policy_document and every question goes through
// search_sales_policy, exactly as a client would call them. No network.
//
// It fails the build if found-in-the-top-three or correct abstentions drop
// below the test embedder's baseline in evals/retrieval-baseline.json. The
// real model's numbers come from `npm run eval:retrieval` (NOTES.md).
import { beforeAll, describe, expect, it } from "vitest";
import { type Answer, baselineSchema, questionSetSchema, regressions, score, type Score } from "../evals/score";
import { TEST_MODEL } from "../src/ai/test-embedder";
import { splitRules } from "../src/policies/split";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";
import { tool } from "./tenancy/fixtures";

// Read at build time: the Workers runtime has no file system.
const files = import.meta.glob(["../policies/**/*", "../evals/*.json"], { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
const read = (path: string) => {
  const text = files[path];
  if (text === undefined) throw new Error(`No ${path}`);
  return text;
};
const set = questionSetSchema.parse(JSON.parse(read("../evals/retrieval.json")));
const baseline = baselineSchema.parse(JSON.parse(read("../evals/retrieval-baseline.json")))[TEST_MODEL];

const companies: Record<"company-a" | "company-b", TestUser> = {} as never;
let result: Score;

beforeAll(async () => {
  companies["company-a"] = await signUpAndGetToken("Eval Company A");
  companies["company-b"] = await signUpAndGetToken("Eval Company B");
  // Company B on the enterprise tier, so the set also runs in a dedicated
  // database, as in the dev eval.
  await withOwnerDb((db) =>
    db.query("insert into tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_1')", [
      companies["company-b"].orgId,
    ]),
  );

  // Each company's policies, the documents that count, through the tool.
  for (const [policySet, admin] of Object.entries(companies)) {
    const manifest = JSON.parse(read(`../policies/${policySet}/documents.json`)) as {
      documents: { document_id: string; file: string; counts: boolean }[];
    };
    for (const entry of manifest.documents.filter((document) => document.counts)) {
      const text = read(`../policies/${policySet}/${entry.file}`);
      const title = splitRules(text).title ?? entry.document_id;
      const added = await tool(admin, "add_policy_document", { document_id: entry.document_id, title, text });
      if (added.isError) throw new Error(`Loading ${policySet}/${entry.file}: ${JSON.stringify(added)}`);
    }
  }

  // Every question, as its company.
  const answers = new Map<string, Answer>();
  for (const question of set.questions) {
    const found = await tool(companies[question.company], "search_sales_policy", { question: question.question });
    if (found.isError) throw new Error(`${question.id}: ${JSON.stringify(found)}`);
    answers.set(question.id, { abstained: found.structuredContent.abstained, passages: found.structuredContent.passages });
  }
  result = score(set.questions, answers);
}, 300_000);

describe("retrieval question set (test embedder)", () => {
  it("has twelve questions, six per company, five answerable and one off-topic each", () => {
    for (const company of ["company-a", "company-b"] as const) {
      const own = set.questions.filter((question) => question.company === company);
      expect(own).toHaveLength(6);
      expect(own.filter((question) => question.expect === "abstain")).toHaveLength(1);
    }
  });

  it("expects only passages that exist: each expected line is a numbered rule in that document", () => {
    for (const question of set.questions) {
      if (question.expect === "abstain") continue;
      const lines = splitRules(read(`../policies/${question.company}/${question.expect.document}.md`)).passages.map((p) => p.line);
      expect(lines, question.id).toContain(question.expect.line);
    }
  });

  it("does not drop below the baseline for found-in-the-top-three or correct abstentions", () => {
    expect(baseline, "evals/retrieval-baseline.json needs a test-lexicon-v1 entry").toBeDefined();
    const failed = result.results
      .filter((row) => !row.pass)
      .map((row) => `${row.id} expected ${JSON.stringify(row.expect)}, got ${JSON.stringify(row.answer.passages.map((p) => `${p.document_id}:${p.line}`))}`);
    console.log(`Retrieval (test embedder): found ${result.found}/${result.answerable}, abstained ${result.abstained}/${result.offTopic}`);
    expect(regressions(result, baseline!), failed.join("\n")).toEqual([]);
  });
});
