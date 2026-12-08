// The embedding helpers and the sample policies, without any network:
// vitest.config.ts sets EMBEDDINGS to "test" and turns remote bindings off.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentModel, embed, EmbeddingError } from "../src/ai/embed";
import { TEST_MODEL, testEmbed } from "../src/ai/test-embedder";
import { checkVectors, EMBEDDING_DIMENSIONS, toPgVector, vectorsFromBgeM3, WORKERS_AI_MODEL } from "../src/ai/vectors";
import { splitRules } from "../src/policies/split";

// The sample policies, read at build time (the Workers runtime has no file
// system).
const files = import.meta.glob("../policies/**/*", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const policy = (path: string) => {
  const text = files[`../policies/${path}`];
  if (text === undefined) throw new Error(`No policies/${path}`);
  return text;
};

const cosine = (a: number[], b: number[]) => a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
const fakeVector = (length: number) => Array.from({ length }, (_, index) => (index % 7) / 7 + 0.01);

// Some tests switch the embedder; put it back after each.
const original = env.EMBEDDINGS;
afterEach(() => {
  (env as { EMBEDDINGS: string }).EMBEDDINGS = original;
  vi.restoreAllMocks();
});

describe("the test embedder (test-lexicon-v1)", () => {
  it("gives 1,024 numbers of length 1, the same every time", () => {
    const vector = testEmbed("Can I give a new customer 20% off?");
    expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(Math.hypot(...vector)).toBeCloseTo(1, 10);
    expect(testEmbed("Can I give a new customer 20% off?")).toEqual(vector);
  });

  it("puts words its list treats as the same meaning closer than unrelated ones", () => {
    const question = testEmbed("how do I get my money back");
    const refundRule = testEmbed("Customers may return unopened items within 30 days for a full refund.");
    const paperRule = testEmbed("A ream of white A4 sheets for everyday office printing.");
    expect(cosine(question, refundRule)).toBeGreaterThan(cosine(question, paperRule));
  });

  it("still gives a valid vector for text with no usable words", () => {
    expect(() => checkVectors([testEmbed("?? !!")], 1, TEST_MODEL)).not.toThrow();
  });
});

describe("checkVectors fails loudly", () => {
  it("accepts one vector of exactly 1,024 numbers per text", () => {
    expect(checkVectors([fakeVector(1024), fakeVector(1024)], 2, "m")).toHaveLength(2);
  });

  it.each([
    ["768 numbers (another model's size)", [fakeVector(768)], 1, /768 numbers .* exactly 1024/],
    ["1,536 numbers", [fakeVector(1536)], 1, /1536 numbers/],
    ["fewer vectors than texts", [fakeVector(1024)], 2, /1 embedding\(s\) for 2 text\(s\)/],
    ["a NaN", [[...fakeVector(1023), Number.NaN]], 1, /not a number/],
    ["all zeros", [new Array(1024).fill(0)], 1, /all-zero/],
  ])("refuses %s", (_name, vectors, count, message) => {
    expect(() => checkVectors(vectors, count, "m")).toThrow(EmbeddingError);
    expect(() => checkVectors(vectors, count, "m")).toThrow(message);
  });

  it("refuses a bge-m3 answer with no data", () => {
    expect(() => vectorsFromBgeM3({ shape: [1, 1024] })).toThrow(EmbeddingError);
    expect(vectorsFromBgeM3({ shape: [1, 3], data: [[1, 2, 3]] })).toEqual([[1, 2, 3]]);
  });

  it("writes a vector the way pgvector reads it", () => {
    expect(toPgVector([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});

describe("embed()", () => {
  it('uses the test embedder when EMBEDDINGS is "test", and never calls Workers AI', async () => {
    const run = vi.spyOn(env.AI, "run");
    const result = await embed(["unopened returns", "net 30 terms"]);
    expect(result.model).toBe(TEST_MODEL);
    expect(currentModel()).toBe(TEST_MODEL);
    expect(result.vectors).toHaveLength(2);
    expect(run).not.toHaveBeenCalled();
  });

  it('calls bge-m3 through the AI binding when EMBEDDINGS is "workers-ai", in batches', async () => {
    (env as { EMBEDDINGS: string }).EMBEDDINGS = "workers-ai";
    const run = vi.spyOn(env.AI, "run").mockImplementation((async (_model: string, input: { text: string[] }) => ({
      shape: [input.text.length, 1024],
      data: input.text.map(() => fakeVector(1024)),
    })) as never);
    const texts = Array.from({ length: 45 }, (_, index) => `rule ${index + 1}`);
    const result = await embed(texts);
    expect(result.model).toBe(WORKERS_AI_MODEL);
    expect(result.vectors).toHaveLength(45);
    expect(run).toHaveBeenCalledTimes(3); // 20 + 20 + 5
    expect(run.mock.calls[0]?.[0]).toBe("@cf/baai/bge-m3");
  });

  it("fails loudly when the model returns vectors of the wrong size", async () => {
    (env as { EMBEDDINGS: string }).EMBEDDINGS = "workers-ai";
    vi.spyOn(env.AI, "run").mockResolvedValue({ shape: [1, 768], data: [fakeVector(768)] } as never);
    await expect(embed(["a question"])).rejects.toThrow(/768 numbers .* exactly 1024/);
  });

  it("refuses an unknown EMBEDDINGS value and empty text", async () => {
    (env as { EMBEDDINGS: string }).EMBEDDINGS = "openai";
    await expect(embed(["x"])).rejects.toThrow(/must be "workers-ai" or "test"/);
    (env as { EMBEDDINGS: string }).EMBEDDINGS = original;
    await expect(embed(["  "])).rejects.toThrow(/empty text/);
  });
});

describe("the sample policies", () => {
  const sets = ["company-a", "company-b"];

  it.each(sets)("%s: every file that counts has a title and numbered rules, one passage each", (set) => {
    const manifest = JSON.parse(policy(`${set}/documents.json`)) as { documents: { file: string; counts: boolean }[] };
    for (const entry of manifest.documents.filter((document) => document.counts)) {
      const text = policy(`${set}/${entry.file}`);
      const { title, passages } = splitRules(text);
      expect(title, entry.file).not.toBeNull();
      expect(passages.length, entry.file).toBeGreaterThanOrEqual(3);
      // Each passage's line number points at that rule in the file.
      const lines = text.split(/\r?\n/);
      for (const passage of passages) expect(lines[passage.line - 1]).toContain(passage.content);
    }
  });

  it("gives company B a lower discount limit than company A (rule 1 of discounts.md)", () => {
    const a = splitRules(policy("company-a/discounts.md")).passages[0];
    const b = splitRules(policy("company-b/discounts.md")).passages[0];
    expect(a).toMatchObject({ line: 4 });
    expect(a?.content).toContain("up to 15%");
    expect(b?.content).toContain("up to 10%");
  });

  it("marks the old 2025 discount policy as not counting", () => {
    const manifest = JSON.parse(policy("company-a/documents.json")) as { documents: { document_id: string; counts: boolean }[] };
    expect(manifest.documents.find((document) => document.document_id === "discounts-2025")?.counts).toBe(false);
  });

  it("splits only numbered rules, and refuses a rule that is too long", () => {
    const text = "# Title\nOwner: someone\n\n1. First rule.\nA note, not a rule.\n2) Second rule.";
    expect(splitRules(text)).toEqual({
      title: "Title",
      passages: [
        { line: 4, content: "First rule." },
        { line: 6, content: "Second rule." },
      ],
    });
    expect(() => splitRules(`1. ${"x".repeat(2001)}`)).toThrow(/longer than 2000/);
  });
});
