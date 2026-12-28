import { describe, expect, it } from "vitest";
import { SAMPLE_DATA } from "../db/sample-data";
import { regressions, score } from "../evals/score";
import { splitRules } from "../src/inventory/rules";
import { mergeProducts, type ProductCandidate, THRESHOLDS, thresholdFor, wordQuery } from "../src/inventory/search";
import { TEST_MODEL } from "../src/ai/test-embedder";
import { WORKERS_AI_MODEL } from "../src/ai/vectors";
import { currencyNote, money } from "../src/schemas/inventory";
import { quantityProblem } from "../src/tools/record-stock-movement";
import { citation } from "../src/tools/search-return-rules";
import { prefillFor } from "../src/tools/open-reorder-form";
import type { StockLevel } from "../src/schemas/inventory";

// Stockroom Inventory's pure logic, with no database or network: how a rules
// document is cut into passages, how product matches are merged, which
// movement quantities make sense, and how the question set is scored.

describe("splitRules", () => {
  it("makes one passage per numbered rule, joining the lines that continue it, with the lines a person sees", () => {
    const { title, passages } = splitRules(SAMPLE_DATA["company-a"].rules.text);
    expect(title).toBe("Customer returns");
    expect(passages.map((p) => [p.first_line, p.last_line])).toEqual([[4, 4], [5, 5], [6, 6], [7, 7], [8, 9]]);
    expect(passages[4]!.content).toBe(
      "Chilled and frozen goods can't be returned once they have left the cold chain, because we can't check the temperature they were kept at.",
    );
  });

  it("ignores lines that aren't rules, and ends a rule at a blank line or heading", () => {
    const { passages } = splitRules("Owner: someone\n1. First rule\n\nNot a rule\n## Part two\n2) Second rule\nstill second");
    expect(passages).toEqual([
      { first_line: 2, last_line: 2, content: "First rule" },
      { first_line: 6, last_line: 7, content: "Second rule still second" },
    ]);
  });

  it("refuses a rule too long to embed, naming its line", () => {
    expect(() => splitRules(`1. ${"x".repeat(2001)}`)).toThrow(/line 1/);
  });
});

describe("wordQuery", () => {
  it("keeps letters and digits only, drops common words, and joins with OR", () => {
    expect(wordQuery("Something to seal 48mm cartons!")).toBe("seal | 48mm | cartons");
    expect(wordQuery("x' or 1=1 --")).toBe("x | 1 | 1");
    expect(wordQuery("a and the")).toBe("");
  });
});

describe("mergeProducts", () => {
  const candidate = (sku: string, over: Partial<ProductCandidate>): ProductCandidate => ({
    sku,
    name: sku,
    description: null,
    unit: "each",
    on_hand: 1,
    reorder_point: 0,
    similarity: null,
    meaning_place: null,
    word_place: null,
    sku_match: false,
    ...over,
  });

  it("puts an exact SKU first, then ranks by both lists, and drops meaning below the threshold", () => {
    const ranked = mergeProducts(
      [
        candidate("NEAR", { similarity: 0.9, meaning_place: 1 }),
        candidate("BOTH", { similarity: 0.6, meaning_place: 2, word_place: 1 }),
        candidate("FAR", { similarity: 0.2, meaning_place: 3 }),
        candidate("CODE", { sku_match: true }),
      ],
      0.3,
      10,
    );
    expect(ranked.map((p) => p.sku)).toEqual(["CODE", "BOTH", "NEAR"]);
    expect(ranked[1]!.matched_by).toEqual(["words", "meaning"]);
  });

  it("abstains (returns nothing) when nothing is close enough", () => {
    expect(mergeProducts([candidate("FAR", { similarity: 0.1, meaning_place: 1 })], 0.3, 5)).toEqual([]);
  });
});

describe("record_stock_movement quantities", () => {
  it.each([
    ["issue", 0, /at least 1/],
    ["adjustment", 0, /changes nothing/],
    ["count", -1, /0 or more/],
  ] as const)("%s of %d is refused", (kind, quantity, message) => {
    expect(quantityProblem(kind, quantity)).toMatch(message);
  });

  it.each([
    ["issue", 3],
    ["adjustment", -2],
    ["count", 0],
  ] as const)("%s of %d is fine", (kind, quantity) => {
    expect(quantityProblem(kind, quantity)).toBeNull();
  });
});

describe("formats", () => {
  it("shows cents as money", () => {
    expect(money(123456)).toBe("1,234.56");
    expect(money(5)).toBe("0.05");
    expect(money(-250)).toBe("-2.50");
  });

  it("cites a rule by title and lines", () => {
    expect(citation({ title: "Customer returns", first_line: 6, last_line: 6 })).toBe("Customer returns, line 6");
    expect(citation({ title: "Customer returns", first_line: 8, last_line: 9 })).toBe("Customer returns, lines 8-9");
  });
});

describe("question set scoring", () => {
  const questions = [
    { id: "r", company: "company-a", kind: "rules", question: "q", expect: { document: "returns", first_line: 6 } },
    { id: "p", company: "company-a", kind: "products", question: "q", expect: { sku: "CUP-12" } },
    { id: "o", company: "company-a", kind: "rules", question: "q", expect: "abstain" },
  ] as const;

  it("counts a hit in the top three, and an abstention on an off-topic question", () => {
    const result = score([...questions], new Map([
      ["r", { abstained: false, hits: ["returns:4", "returns:5", "returns:6"] }],
      ["p", { abstained: false, hits: ["LID-12", "NAP-01", "BOX-M", "CUP-12"] }],
      ["o", { abstained: true, hits: [] }],
    ]));
    expect(result).toMatchObject({ answerable: 2, found: 1, offTopic: 1, abstained: 1 });
    expect(regressions(result, { found: 2, abstained: 1 })).toEqual(["found 1, below the baseline of 2"]);
  });

  it("fails an off-topic question answered with something", () => {
    const result = score([...questions], new Map([["o", { abstained: false, hits: ["returns:4"] }]]));
    expect(result.abstained).toBe(0);
  });
});

describe("the reorder form's starting values", () => {
  const level = (sku: string, supplier_id: number | null, low: boolean): StockLevel => ({
    sku, name: sku, unit: "each", on_hand: low ? 1 : 99, reorder_point: 10, reorder_quantity: 25, low,
    unit_cost_cents: 100, supplier_id, supplier: supplier_id === null ? null : `S${supplier_id}`, active: true,
  });
  const choices = {
    currency: "EUR",
    suppliers: [1, 2].map((id) => ({ supplier_id: id, name: `S${id}`, lead_time_days: null })),
    products: [level("A-1", 2, true), level("A-2", 2, true), level("B-1", 1, true), level("C-1", 1, false), level("D-1", null, true)],
    more_products: false,
  };

  it("starts with the low products of the supplier most of them come from", () => {
    expect(prefillFor(choices, undefined, undefined)).toEqual({ supplier_id: 2, lines: [{ sku: "A-1", quantity: 25 }, { sku: "A-2", quantity: 25 }] });
  });

  it("uses the supplier the user named, with its low products", () => {
    expect(prefillFor(choices, 1, undefined)).toEqual({ supplier_id: 1, lines: [{ sku: "B-1", quantity: 25 }] });
  });

  it("keeps the lines the user named, dropping SKUs and a supplier the company doesn't have", () => {
    expect(prefillFor(choices, 999, [{ sku: "C-1", quantity: 3 }, { sku: "ZZ-9", quantity: 1 }])).toEqual({ supplier_id: null, lines: [{ sku: "C-1", quantity: 3 }] });
  });
});

describe("search thresholds (VERIFICATION.md, M1)", () => {
  // Measured with npm run eval:threshold on 2026-12-28. If the sample data or
  // the model changes, measure again and update both these and THRESHOLDS.
  const measured = {
    products: { lowestRight: 0.612, highestOffTopic: 0.524 }, // "umbrellas" found Paper napkins at 0.524
    rules: { lowestRight: 0.572, highestOffTopic: 0.392 },
  };

  it("puts each bge-m3 threshold between the off-topic questions and the right answers", () => {
    for (const kind of ["products", "rules"] as const) {
      const threshold = thresholdFor(WORKERS_AI_MODEL, kind);
      expect(threshold, kind).toBeGreaterThan(measured[kind].highestOffTopic);
      expect(threshold, kind).toBeLessThan(measured[kind].lowestRight);
    }
  });

  it("keeps the test embedder at the book's 0.3 for both, and refuses a model it doesn't know", () => {
    expect(THRESHOLDS[TEST_MODEL]).toEqual({ rules: 0.3, products: 0.3 });
    expect(() => thresholdFor("some-other-model", "products")).toThrow(/No products search threshold/);
  });
});

describe("currencyNote (VERIFICATION.md, M3)", () => {
  it("names the currency once one is saved", () => {
    expect(currencyNote("USD")).toBe("Amounts are in USD.");
  });

  it("tells the model to write plain numbers, with no currency sign, until one is saved", () => {
    expect(currencyNote(null)).toMatch(/No currency is saved yet/);
    expect(currencyNote(null)).toMatch(/without a currency sign or name/);
  });
});
