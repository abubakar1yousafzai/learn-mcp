// search_sales_policy and find_products, with the test embedder and three
// real companies:
//   A  shared tier (fixtures.ts)
//   B  enterprise tier, in its own database (fixtures.ts)
//   C  shared tier too, made here, so A and C share the same tables and only
//      row-level security and the tenant transaction keep them apart. A and
//      B can't leak into each other's tables (different databases); A and C
//      could, if the search ever ran outside the company's transaction.
//
// The test this step's checklist asks for is the first one: one company's
// search never returns another company's passage, even when the question is
// the other company's rule word for word.
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { TEST_MODEL, testEmbed } from "../../src/ai/test-embedder";
import { toPgVector } from "../../src/ai/vectors";
import { withDb } from "../../src/db/client";
import { mergeProducts, type ProductCandidate, wordQuery } from "../../src/policies/search";
import { signUpAndGetToken, type TestUser } from "../auth-helpers";
import { withEnterpriseOwnerDb, withOwnerDb } from "../owner-db";
import { type Pair, POLICY_RULES, tool, twoCompanies } from "./fixtures";

// What the isolation tests need of a company: who asks, and the marker every
// one of its passages, titles and product descriptions carries.
type Searcher = { label: string; users: TestUser[]; marker: string; rules: string[]; productId: number };

let pair: Pair;
let loner: TestUser; // a company with no policies and no embedded products
let a: Searcher;
let b: Searcher;
let c: Searcher;

// C's rules: B's wording with C's marker, so they are as close as possible to
// A's (same topics, different numbers) while living in A's own tables.
const C_RULES = POLICY_RULES.B.map(([line, rule]) => [line, rule.replace("B-Only", "C-Only")] as const);
const C_PRODUCT_ID = 880_000 + Math.floor(Math.random() * 10_000);

beforeAll(async () => {
  pair = await twoCompanies();
  loner = await signUpAndGetToken("Lena No-Policies");
  const carl = await signUpAndGetToken("Carl C-Shared");
  // C's own rows in the SHARED database, written as the owner with C set.
  await withOwnerDb(async (db) => {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [carl.orgId]);
    await db.query("insert into categories (org_id, category_id, name) values ($1, $2, 'C-Only Category')", [carl.orgId, C_PRODUCT_ID]);
    const description = "C-Only insulated cold box that keeps vaccines and chilled food cold.";
    await db.query(
      `insert into products (org_id, product_id, category_id, name, list_price, description, description_embedding, description_model)
       values ($1, $2, $2, 'C-Only Widget', 555, $3, $4::vector, $5)`,
      [carl.orgId, C_PRODUCT_ID, description, toPgVector(testEmbed(description)), TEST_MODEL],
    );
    await db.query(
      "insert into policy_documents (org_id, document_id, title, file, updated_by) values ($1, 'sales-policy', 'C-Only Sales policy', 'sales-policy.md', 'test')",
      [carl.orgId],
    );
    for (const [line, rule] of C_RULES) {
      await db.query(
        "insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, 'sales-policy', $2, $3, $4::vector, $5)",
        [carl.orgId, line, rule, toPgVector(testEmbed(rule)), TEST_MODEL],
      );
    }
    await db.query("commit");
  });

  const rulesOf = (label: "A" | "B") => POLICY_RULES[label].map(([, rule]) => rule);
  a = { label: "A", users: [pair.a.admin, pair.a.member], marker: pair.a.marker, rules: rulesOf("A"), productId: pair.a.only.product_id };
  b = { label: "B", users: [pair.b.admin, pair.b.member], marker: pair.b.marker, rules: rulesOf("B"), productId: pair.b.only.product_id };
  c = { label: "C", users: [carl], marker: "C-Only", rules: C_RULES.map(([, rule]) => rule), productId: C_PRODUCT_ID };
});

// Every pair that must stay apart, both ways.
const pairs = (): [Searcher, Searcher][] => [
  [a, b],
  [b, a],
  [a, c],
  [c, a],
];

describe("tenant isolation", () => {
  it("never returns another company's passage, even for that company's own rule word for word", async () => {
    for (const [asker, victim] of pairs()) {
      const questions = [
        "How much discount can I give without approval?",
        "Can a customer get a refund on unopened items?",
        "When is an invoice due?",
        // The victim's rules, exactly: the nearest any question can be to them.
        ...victim.rules,
      ];
      for (const question of questions) {
        for (const user of asker.users) {
          const result = await tool(user, "search_sales_policy", { question });
          const what = `${asker.label} asks "${question}"`;
          expect(result.isError, what).not.toBe(true);
          expect(JSON.stringify(result), `${what} shows ${victim.marker}`).not.toContain(victim.marker);
          expect(result.structuredContent.passages.length, what).toBeGreaterThan(0);
          for (const passage of result.structuredContent.passages) {
            expect(passage.content, what).toContain(asker.marker);
            expect(passage.title, what).toContain(asker.marker);
          }
        }
      }
    }
    // About 40 calls, each a real round trip to a Neon branch from this machine.
  }, 300_000);

  it("finds only the company's own products", async () => {
    for (const [asker, victim] of pairs()) {
      const result = await tool(asker.users[0]!, "find_products", { looking_for: "something that keeps vaccines cold" });
      expect(JSON.stringify(result), `${asker.label} find_products`).not.toContain(victim.marker);
      expect(result.structuredContent.products.map((p: { product_id: number }) => p.product_id)).toEqual([asker.productId]);
    }
  });
});

describe("search_sales_policy", () => {
  it("cites the rule with its document, line and similarity", async () => {
    const result = await tool(pair.a.admin, "search_sales_policy", { question: "How much discount can I give without approval?" });
    const { abstained, passages, threshold, model, message } = result.structuredContent;
    expect(abstained).toBe(false);
    expect(model).toBe(TEST_MODEL);
    expect(threshold).toBe(0.3);
    expect(passages.length).toBeGreaterThanOrEqual(1);
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages[0]).toMatchObject({ document_id: "sales-policy", file: "sales-policy.md", line: 4 });
    expect(passages[0].similarity).toBeGreaterThanOrEqual(threshold);
    expect(passages[0].similarity).toBeLessThanOrEqual(1);
    // Every passage offered clears the threshold, closest first.
    const similarities = passages.map((p: { similarity: number }) => p.similarity);
    expect(similarities.every((s: number) => s >= threshold)).toBe(true);
    expect([...similarities].sort((x, y) => y - x)).toEqual(similarities);
    expect(message).toMatch(/cite each rule/);
    expect(result.content[0].text).toContain("line 4");
  });

  it("gives each company its own rule for the same question", async () => {
    const question = "How much discount can I give without approval?";
    const a = await tool(pair.a.admin, "search_sales_policy", { question });
    const b = await tool(pair.b.admin, "search_sales_policy", { question });
    expect(a.structuredContent.passages[0].content).toContain("up to 15%");
    expect(b.structuredContent.passages[0].content).toContain("up to 10%");
  });

  it("abstains, with no passages, when nothing is close enough", async () => {
    const result = await tool(pair.a.admin, "search_sales_policy", { question: "What is the capital of France?" });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent.message).toMatch(/policies do not cover it/);
    expect(result.structuredContent.message).toMatch(/Do not answer from general knowledge/);
  });

  it("abstains with a plain message for a company that has no policies", async () => {
    const result = await tool(loner, "search_sales_policy", { question: "How much discount can I give?" });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent.message).toMatch(/no sales policies loaded/);
  });

  it("refuses to mix models: passages from another model must be embedded again", async () => {
    // B's passages, in B's own database, as if embedded by an older model.
    const setModel = (model: string) =>
      withEnterpriseOwnerDb((db) => db.query("update policy_passages set embedding_model = $2 where org_id = $1", [pair.b.admin.orgId, model]));
    await setModel("old-model");
    try {
      const result = await tool(pair.b.admin, "search_sales_policy", { question: "How much discount can I give?" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/embedded with old-model, not test-lexicon-v1/);
    } finally {
      await setModel(TEST_MODEL);
    }
  });

  it("validates the question", async () => {
    const result = await tool(pair.a.admin, "search_sales_policy", { question: "hi" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/at least 3 characters/);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for, with its id, price and description", async () => {
    const result = await tool(pair.a.member, "find_products", { looking_for: "something to keep vaccines cold", limit: 3 });
    const [first] = result.structuredContent.products;
    expect(result.structuredContent.abstained).toBe(false);
    expect(first).toMatchObject({ product_id: pair.a.only.product_id, list_price: 777 });
    expect(first.description).toContain("vaccines");
    expect(first.similarity).toBeGreaterThanOrEqual(result.structuredContent.threshold);
  });

  it("finds a product by a code in its name, by words (hybrid search)", async () => {
    // Sample product 14 is "Shipping Labels 4x6 (250)". Its description says
    // "4 by 6 inch", and names aren't embedded, so only search by words can
    // match the code. (It has no embedding here at all.)
    const result = await tool(pair.a.admin, "find_products", { looking_for: "Do we stock 4x6?" });
    expect(result.structuredContent.abstained).toBe(false);
    expect(result.structuredContent.products[0]).toMatchObject({ product_id: 14, name: "Shipping Labels 4x6 (250)", matched_by: ["words"] });
    expect(result.content[0].text).toContain("matched by words");
  });

  it("says why each product matched: meaning, words or both", async () => {
    const result = await tool(pair.a.admin, "find_products", { looking_for: "something to keep vaccines cold" });
    expect(result.structuredContent.products[0].matched_by).toEqual(["meaning", "words"]);
  });

  it("abstains when nothing in the catalogue fits", async () => {
    const result = await tool(pair.a.admin, "find_products", { looking_for: "a song about the ocean at night" });
    expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
  });

  it("says plainly when the company's products haven't been embedded", async () => {
    const result = await tool(loner, "find_products", { looking_for: "something for spills" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/npm run embed/);
  });
});

describe("merging search by meaning and by words", () => {
  const candidate = (id: number, similarity: number | null, meaning: number | null, words: number | null): ProductCandidate => ({
    product_id: id,
    name: `P${id}`,
    category: "C",
    list_price: 1,
    description: "d",
    similarity,
    meaning_place: meaning,
    word_place: words,
  });

  it("offers word matches and meaning matches above the threshold, best fused score first", () => {
    const merged = mergeProducts(
      [
        candidate(1, 0.9, 1, null), // meaning only, close: offered
        candidate(2, 0.45, 2, 1), // below the threshold, but a word matched: offered
        candidate(3, 0.4, 3, null), // meaning only, below the threshold: not offered
        candidate(4, null, null, 2), // words only, not embedded: offered
      ],
      0.5,
      10,
    );
    // 2 is in both lists (1/62 + 1/61), so it beats 1 (1/61) and 4 (1/62).
    expect(merged.map((p) => [p.product_id, p.matched_by])).toEqual([
      [2, ["words"]],
      [1, ["meaning"]],
      [4, ["words"]],
    ]);
    expect(mergeProducts([candidate(3, 0.4, 1, null)], 0.5, 10)).toEqual([]);
    expect(mergeProducts([candidate(1, 0.9, 1, 1), candidate(2, 0.9, 2, 2)], 0.5, 1)).toHaveLength(1);
  });

  it("turns the user's text into a safe OR query of words", () => {
    expect(wordQuery("Do we stock 4x6?")).toBe("do | we | stock | 4x6");
    // Nothing that could be tsquery syntax survives.
    expect(wordQuery("tape' & !(48mm) | :*")).toBe("tape | 48mm");
    expect(wordQuery("?!")).toBe("");
  });
});

// Below the tools: the connector role (stockroom_app, what the Worker runs
// as) in the shared database, where A's passages live beside other
// companies' (the "loner" and any other test's). Each check runs in a
// transaction that is always rolled back.
async function asConnector<T>(company: string | null, work: (db: Client) => Promise<T>): Promise<T> {
  return withDb("HYPERDRIVE", async (db) => {
    await db.query("begin");
    try {
      if (company !== null) await db.query("select set_config('app.tenant_id', $1, true)", [company]);
      return await work(db);
    } finally {
      await db.query("rollback");
    }
  });
}

describe("row-level security on the new tables", () => {
  it("shows the connector only the company set for the transaction, and nothing with none set", async () => {
    // A query with NO org_id filter at all: only the policies limit it.
    const orgs = "select distinct org_id from policy_passages union select distinct org_id from policy_documents";
    const forA = await asConnector(pair.a.admin.orgId, (db) => db.query<{ org_id: string }>(orgs));
    expect(forA.rows.map((row) => row.org_id)).toEqual([pair.a.admin.orgId]);
    const forNobody = await asConnector(null, (db) => db.query(orgs));
    expect(forNobody.rows).toEqual([]);
    // The owner, who bypasses the policies, sees the other company's rows are
    // really there (the loner's document is added for this check).
    await withOwnerDb((db) =>
      db.query("insert into policy_documents (org_id, document_id, title, file, updated_by) values ($1, 'x', 'X', 'x.md', 'test') on conflict do nothing", [
        loner.orgId,
      ]),
    );
    const owner = await withOwnerDb((db) => db.query("select 1 from policy_documents where org_id = $1", [loner.orgId]));
    expect(owner.rows).toHaveLength(1);
  });

  it("won't let the connector write a passage in another company's name", async () => {
    const write = asConnector(pair.a.admin.orgId, (db) =>
      db.query("insert into policy_documents (org_id, document_id, title, file, updated_by) values ($1, 'stolen', 'Stolen', 's.md', 'test')", [
        loner.orgId,
      ]),
    );
    await expect(write).rejects.toThrow(/row-level security/);
  });
});
