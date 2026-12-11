// npm run eval:product-codes            the real model (bge-m3), on the dev branch
// npm run eval:product-codes -- --test  the test embedder
//
// The experiment behind find_products' hybrid search. Book lesson 19.14
// says add search by words beside search by meaning only when a question set
// shows it helps. This runs the three product-code questions in
// evals/product-codes.json against eval_company_a (made by
// `npm run eval:retrieval`; run that first), with the very search
// find_products uses (src/policies/search.ts), and shows the expected
// product's place three ways:
//   meaning  by description embedding only, and what survives the threshold
//   words    Postgres full-text search on name and description only
//   hybrid   both, merged by reciprocal rank fusion (what find_products offers)
// The result and the decision are in NOTES.md.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { SHARED_DATABASE } from "../db/databases.ts";
import { mergeProducts, type ProductCandidate, searchProducts, thresholdFor } from "../src/policies/search.ts";
import { embedder, withClient } from "./policy-loader.ts";
import { ownerUrlFor } from "./owner-url.ts";

const ORG = "eval_company_a";
const LIMIT = 5;

const set = z
  .object({ about: z.string(), questions: z.array(z.object({ id: z.string(), question: z.string(), expect: z.number().int() })) })
  .parse(JSON.parse(await readFile(join(import.meta.dirname, "..", "evals", "product-codes.json"), "utf8")));

const using = embedder(process.argv.includes("--test"));
const threshold = thresholdFor(using.model);

const place = (ids: number[], id: number) => {
  const index = ids.indexOf(id);
  return index === -1 ? "-" : String(index + 1);
};
const byPlace = (candidates: ProductCandidate[], key: "meaning_place" | "word_place") =>
  candidates
    .filter((candidate) => candidate[key] !== null)
    .sort((x, y) => x[key]! - y[key]!)
    .slice(0, LIMIT);

try {
  const vectors = await using.embed(set.questions.map((question) => question.question));
  const rows: string[] = [];
  const tally = { meaning: 0, words: 0, hybrid: 0 };
  await withClient(ownerUrlFor(SHARED_DATABASE, false), async (client) => {
    for (const [index, question] of set.questions.entries()) {
      await client.query("begin");
      try {
        await client.query("select set_config('app.tenant_id', $1, true)", [ORG]);
        const found = await searchProducts(client, ORG, question.question, vectors[index]!, using.model);
        if (found.status !== "found") throw new Error(`${ORG} has no product embeddings: run npm run eval:retrieval first.`);
        const meaningAll = byPlace(found.candidates, "meaning_place");
        // What search by meaning alone would offer: only hits past the threshold.
        const meaning = meaningAll.filter((hit) => (hit.similarity ?? 0) >= threshold).map((hit) => hit.product_id);
        const words = byPlace(found.candidates, "word_place").map((hit) => hit.product_id);
        const hybrid = mergeProducts(found.candidates, threshold, LIMIT).map((hit) => hit.product_id);

        if (meaning[0] === question.expect) tally.meaning++;
        if (words[0] === question.expect) tally.words++;
        if (hybrid[0] === question.expect) tally.hybrid++;
        const expected = found.candidates.find((hit) => hit.product_id === question.expect);
        rows.push(
          `${question.id}  "${question.question}" expect ${question.expect}
` +
            `      meaning: place ${place(meaningAll.map((hit) => hit.product_id), question.expect)} of ${LIMIT}, ` +
            `similarity ${expected?.similarity?.toFixed(3) ?? "-"}; offered after threshold ${threshold}: [${meaning.join(", ")}]
` +
            `      words:   place ${place(words, question.expect)}, results [${words.join(", ")}]
` +
            `      hybrid:  place ${place(hybrid, question.expect)}, offered [${hybrid.join(", ")}]`,
        );
      } finally {
        await client.query("rollback");
      }
    }
  });
  console.log(`Model ${using.model}, company ${ORG}
`);
  for (const row of rows) console.log(row);
  const n = set.questions.length;
  console.log(`
Expected product offered first: meaning only ${tally.meaning}/${n}, words only ${tally.words}/${n}, hybrid ${tally.hybrid}/${n}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
