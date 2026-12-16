// add_policy_document: admins add or replace a policy document, and
// search_sales_policy can cite it straight away. Members are refused, and so
// are documents that are too large, with nothing written either way.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenant } from "../src/db/tenant";
import { replaceDocument } from "../src/policies/replace";
import { setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";
import { tool } from "./tenancy/fixtures";

let admin: TestUser;
let member: TestUser; // another company's admin, demoted to member there

beforeAll(async () => {
  admin = await signUpAndGetToken("Ada Admin");
  member = await signUpAndGetToken("Max Member");
  await setRole(member, "member");
});

const original = env.EMBEDDINGS;
afterEach(() => {
  (env as { EMBEDDINGS: string }).EMBEDDINGS = original;
  vi.restoreAllMocks();
});

const document = (rules: string[]) => ["# Returns", "Owner: Customer service lead", "", ...rules.map((rule, i) => `${i + 1}. ${rule}`)].join("\n");

const V1 = [
  "Customers may return unopened items within 30 days of delivery for a full refund.",
  "Opened items may be returned within 14 days only if they are faulty.",
  "Customers pay for return shipping unless the item arrived damaged.",
];
const V2 = ["Customers may return unopened items within 60 days of delivery for a full refund."];

// What the company has stored, read as the owner, by document.
const stored = (orgId: string, documentId: string) =>
  withOwnerDb(async (db) => {
    const passages = await db.query<{ line: number; content: string; embedding_model: string }>(
      "select line, content, embedding_model from policy_passages where org_id = $1 and document_id = $2 order by line",
      [orgId, documentId],
    );
    const documents = await db.query<{ title: string; file: string; updated_by: string }>(
      "select title, file, updated_by from policy_documents where org_id = $1 and document_id = $2",
      [orgId, documentId],
    );
    return { document: documents.rows[0] ?? null, passages: passages.rows };
  });

describe("add_policy_document", () => {
  it("adds a document, one passage per numbered rule, which search then cites by line", async () => {
    const result = await tool(admin, "add_policy_document", { document_id: "returns", title: "Returns", text: document(V1) });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toEqual({
      document_id: "returns",
      title: "Returns",
      file: "returns.md",
      passages: 3,
      lines: [4, 5, 6],
      replaced: false,
      model: "test-lexicon-v1",
    });
    // The title and owner lines are not passages.
    const { document: row, passages } = await stored(admin.orgId, "returns");
    expect(row).toEqual({ title: "Returns", file: "returns.md", updated_by: admin.userId });
    expect(passages).toEqual(V1.map((content, i) => ({ line: i + 4, content, embedding_model: "test-lexicon-v1" })));

    const search = await tool(admin, "search_sales_policy", { question: "Can I get a refund on unopened items?" });
    expect(search.structuredContent.passages[0]).toMatchObject({ title: "Returns", file: "returns.md", line: 4 });
  });

  it("replaces the earlier version: its old rules can no longer be found", async () => {
    const result = await tool(admin, "add_policy_document", { document_id: "returns", title: "Returns (2026)", text: document(V2) });
    expect(result.structuredContent).toMatchObject({ replaced: true, passages: 1, lines: [4], title: "Returns (2026)" });
    const { document: row, passages } = await stored(admin.orgId, "returns");
    expect(row?.title).toBe("Returns (2026)");
    expect(passages.map((p) => p.content)).toEqual(V2);

    // The old 30-day rule is gone; the new 60-day rule answers.
    const search = await tool(admin, "search_sales_policy", { question: V1[0]! });
    expect(JSON.stringify(search.structuredContent)).not.toContain("30 days");
    expect(search.structuredContent.passages[0].content).toContain("60 days");
  });

  it("refuses members with 403 Forbidden, and writes nothing", async () => {
    const result = await tool(member, "add_policy_document", { document_id: "returns", title: "Returns", text: document(V1) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins can add or replace policy documents/);
    expect(await stored(member.orgId, "returns")).toEqual({ document: null, passages: [] });
  });

  it.each([
    ["more than 20,000 characters", document(["x"]) + "\n" + "y".repeat(20_001), /too large: text can be at most 20,000 characters/],
    ["more than 50 rules", document(Array.from({ length: 51 }, (_, i) => `Rule number ${i + 1}.`)), /too large: it has 51 numbered rules.*at most 50/],
    ["a rule longer than 2,000 characters", document([`A ${"very ".repeat(450)}long rule.`]), /too large: The rule on line 4 is longer than 2000/],
  ])("refuses a document with %s, and leaves the stored version alone", async (_name, text, message) => {
    const before = await stored(admin.orgId, "returns");
    const result = await tool(admin, "add_policy_document", { document_id: "returns", title: "Returns", text });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(message);
    expect(await stored(admin.orgId, "returns")).toEqual(before);
  });

  it("refuses a document with no numbered rules, and a bad document_id", async () => {
    const noRules = await tool(admin, "add_policy_document", { document_id: "notes", title: "Notes", text: "Just a paragraph of text." });
    expect(noRules.isError).toBe(true);
    expect(noRules.content[0].text).toMatch(/no numbered rules/);

    const badId = await tool(admin, "add_policy_document", { document_id: "Returns Policy!", title: "R", text: document(V1) });
    expect(badId.isError).toBe(true);
    expect(badId.content[0].text).toMatch(/lower-case letters, digits or dashes/);
  });

  it("changes nothing when embedding fails: the earlier version stays whole", async () => {
    const before = await stored(admin.orgId, "returns");
    // The real model's path, answering with vectors of the wrong size.
    (env as { EMBEDDINGS: string }).EMBEDDINGS = "workers-ai";
    vi.spyOn(env.AI, "run").mockResolvedValue({ shape: [3, 768], data: [[0.1], [0.2], [0.3]] } as never);
    const result = await tool(admin, "add_policy_document", { document_id: "returns", title: "Returns", text: document(V1) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/search service could not read the request/);
    expect(await stored(admin.orgId, "returns")).toEqual(before);
  });

  it("rolls the whole replacement back when it fails half-way, in the database", async () => {
    const before = await stored(admin.orgId, "returns");
    expect(before.passages.length).toBeGreaterThan(0);
    // The old version is deleted first; then the passages' insert fails (a
    // 3-number vector doesn't fit vector(1024)). The transaction must undo
    // the delete too.
    const halfWay = withTenant(admin.orgId, (db) =>
      replaceDocument(db, admin.orgId, {
        documentId: "returns",
        title: "Broken",
        file: "returns.md",
        passages: [{ line: 4, content: "A rule." }],
        vectors: [[0.1, 0.2, 0.3]],
        model: "test-lexicon-v1",
        updatedBy: admin.userId,
      }),
    );
    await expect(halfWay).rejects.toThrow(/dimensions/);
    expect(await stored(admin.orgId, "returns")).toEqual(before);
  });
});
