// The retrieval question set, in CI (book lesson 19.16): search by meaning
// over the return rules and the catalog (NOTES.md extra 3), end to end
// through the Worker with the test embedder. Two companies get their sample
// sets (db/sample-data.ts); every question goes through search_return_rules
// or find_products as its own company's staff member, exactly as a client
// would call them. No network.
//
// It fails the build if found-in-the-top-three or correct abstentions drop
// below the test embedder's baseline (evals/retrieval-baseline.json). Each
// question is asked as its company, so a rule or SKU of the other company in
// the answer fails it too: the set doubles as a cross-tenant check.
import { beforeAll, describe, expect, it } from "vitest";
import { SAMPLE_DATA } from "../db/sample-data";
import { type Answer, baselineSchema, hitOfRule, questionSetSchema, regressions, score, type Score } from "../evals/score";
import { TEST_MODEL } from "../src/ai/test-embedder";
import { splitRules } from "../src/inventory/rules";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { addMember, seedInventory, tool } from "./tenancy/fixtures";

// Read at build time: the Workers runtime has no file system.
const files = import.meta.glob("../evals/*.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const set = questionSetSchema.parse(JSON.parse(files["../evals/retrieval.json"]!));
const baseline = baselineSchema.parse(JSON.parse(files["../evals/retrieval-baseline.json"]!))[TEST_MODEL];

const staff: Record<"company-a" | "company-b", TestUser> = {} as never;
let result: Score;

beforeAll(async () => {
  for (const company of ["company-a", "company-b"] as const) {
    const manager = await signUpAndGetToken(`Eval ${company}`);
    await seedInventory(manager.orgId, company);
    staff[company] = await addMember(`Eval staff ${company}`, manager);
  }
  const answers = new Map<string, Answer>();
  for (const q of set.questions) {
    if (q.kind === "rules") {
      const found = await tool(staff[q.company], "search_return_rules", { question: q.question });
      if (found.isError) throw new Error(`${q.id}: ${JSON.stringify(found)}`);
      answers.set(q.id, { abstained: found.structuredContent.abstained, hits: found.structuredContent.passages.map(hitOfRule) });
    } else {
      const found = await tool(staff[q.company], "find_products", { looking_for: q.question, limit: 3 });
      if (found.isError) throw new Error(`${q.id}: ${JSON.stringify(found)}`);
      answers.set(q.id, { abstained: found.structuredContent.abstained, hits: found.structuredContent.products.map((p: { sku: string }) => p.sku) });
    }
  }
  result = score(set.questions, answers);
}, 300_000);

describe("retrieval question set (test embedder)", () => {
  it("has ten questions per company: four answerable and one off-topic, for rules and for products", () => {
    for (const company of ["company-a", "company-b"] as const) {
      for (const kind of ["rules", "products"] as const) {
        const own = set.questions.filter((q) => q.company === company && q.kind === kind);
        expect(own, `${company} ${kind}`).toHaveLength(5);
        expect(own.filter((q) => q.expect === "abstain"), `${company} ${kind}`).toHaveLength(1);
      }
    }
  });

  it("expects only rules and products that exist in that company's sample set", () => {
    for (const q of set.questions) {
      if (q.expect === "abstain") continue;
      const data = SAMPLE_DATA[q.company];
      if ("sku" in q.expect) {
        expect(data.products.map((p) => p.sku), q.id).toContain(q.expect.sku);
      } else {
        expect(q.expect.document, q.id).toBe(data.rules.document_id);
        expect(splitRules(data.rules.text).passages.map((p) => p.first_line), q.id).toContain(q.expect.first_line);
      }
    }
  });

  it("does not drop below the baseline for found-in-the-top-three or correct abstentions", () => {
    expect(baseline, "evals/retrieval-baseline.json needs a test-lexicon-v1 entry").toBeDefined();
    const failed = result.results.filter((r) => !r.pass).map((r) => `${r.id} wanted ${r.wanted}, got ${r.got.join(", ")}`);
    console.log(`Retrieval (test embedder): found ${result.found}/${result.answerable}, abstained ${result.abstained}/${result.offTopic}`);
    expect(regressions(result, baseline!), failed.join("\n")).toEqual([]);
  });
});
