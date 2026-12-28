// Measures where bge-m3's search threshold should sit, from the retrieval
// question set (evals/retrieval.json) and the sample data, with no database:
// it embeds the sample products, the return-rule passages and the questions
// through Workers AI, and prints, per kind, the lowest similarity of a right
// answer and the highest similarity of anything for a question that should
// abstain. A threshold between the two keeps every right answer and drops
// every off-topic one.
//
//   npm run eval:threshold      (from the step folder)
//
// Needs .env.ai (WORKERS_AI_ACCOUNT_ID, WORKERS_AI_API_TOKEN), read by the
// script itself. Costs a few dozen Workers AI embeddings, nothing in Neon.
import { readFileSync } from "node:fs";
import { SAMPLE_DATA, SAMPLE_SETS } from "../db/sample-data.ts";
import { questionSetSchema } from "../evals/score.ts";
import { catalogText } from "../src/inventory/products.ts";
import { splitRules } from "../src/inventory/rules.ts";
import { THRESHOLDS } from "../src/inventory/search.ts";
import { WORKERS_AI_MODEL } from "../src/ai/vectors.ts";
import { embedder } from "./workers-ai.ts";

const cosine = (a: number[], b: number[]): number => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return dot / Math.sqrt(na * nb);
};

const { embed } = embedder(false);
// The question set, plus the questions where verification found the search
// offering a wrong product (VERIFICATION.md, M1). They stay out of CI's set,
// which runs on the test embedder, whose similarities aren't bge-m3's.
const questions = [
  ...questionSetSchema.parse(JSON.parse(readFileSync("evals/retrieval.json", "utf8"))).questions,
  { id: "m1-a", company: "company-a", kind: "products", question: "umbrellas", expect: "abstain" },
  { id: "m1-b", company: "company-a", kind: "products", question: "Do we sell umbrellas?", expect: "abstain" },
  { id: "m1-c", company: "company-a", kind: "products", question: "something to keep food cold during deliveries", expect: { sku: "ICE-PK" } },
  { id: "m1-d", company: "company-b", kind: "products", question: "coffee cups", expect: "abstain" },
] as ReturnType<typeof questionSetSchema.parse>["questions"];
const lowestRight = { rules: 1, products: 1 };
const highestWrong = { rules: 0, products: 0 };

for (const set of SAMPLE_SETS) {
  const data = SAMPLE_DATA[set];
  const passages = splitRules(data.rules.text).passages;
  const products = data.products;
  const [productVectors, passageVectors] = [await embed(products.map(catalogText)), await embed(passages.map((p) => p.content))];
  const asked = questions.filter((q) => q.company === set);
  const questionVectors = await embed(asked.map((q) => q.question));

  for (const [i, q] of asked.entries()) {
    const scored = q.kind === "products"
      ? products.map((p, j) => ({ label: p.sku, right: q.expect !== "abstain" && "sku" in q.expect && q.expect.sku === p.sku, s: cosine(questionVectors[i]!, productVectors[j]!) }))
      : passages.map((p, j) => ({ label: `line ${p.first_line}`, right: q.expect !== "abstain" && "first_line" in q.expect && q.expect.first_line === p.first_line, s: cosine(questionVectors[i]!, passageVectors[j]!) }));
    scored.sort((x, y) => y.s - x.s);
    const right = scored.find((x) => x.right);
    // Exact SKU questions are found by code, not meaning: leave them out.
    const byCode = q.kind === "products" && /^[A-Z0-9][A-Z0-9-]+$/.test(q.question);
    if (right && !byCode) lowestRight[q.kind] = Math.min(lowestRight[q.kind], right.s);
    if (q.expect === "abstain") highestWrong[q.kind] = Math.max(highestWrong[q.kind], scored[0]!.s);
    // The three nearest wrong ones, to see what a threshold would let through.
    const nearestWrong = scored.filter((x) => !x.right).slice(0, 3);
    console.log(`${q.id.padEnd(6)} ${q.expect === "abstain" ? "abstain " : right ? "answer  " : "missing "} ${(right?.s ?? scored[0]!.s).toFixed(3)}  nearest wrong: ${nearestWrong.map((x) => `${x.label} ${x.s.toFixed(3)}`).join(", ")}${byCode ? "  (by code)" : ""}`);
  }
}

console.log(`\nNow: ${WORKERS_AI_MODEL} thresholds ${JSON.stringify(THRESHOLDS[WORKERS_AI_MODEL])}`);
for (const kind of ["rules", "products"] as const) {
  console.log(`${kind.padEnd(8)} lowest right answer ${lowestRight[kind].toFixed(3)}, highest for an off-topic question ${highestWrong[kind].toFixed(3)}`);
}
