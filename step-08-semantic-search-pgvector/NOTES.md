# Step 08 notes

Live URL: not deployed yet (prompt 8).

## Embeddings

- Production uses `@cf/baai/bge-m3` on Workers AI. Each embedding has 1,024 numbers, and the column is `vector(1024)` to match.
- The Worker calls it through the `AI` binding (`src/ai/embed.ts`). `npm run embed` calls the same model over Workers AI's REST API, with a token kept in the git-ignored `.env.ai`.
- Tests and CI use `test-lexicon-v1` (`src/ai/test-embedder.ts`). It is a fixed word list, not a model. It needs no network and gives the same numbers on every run. `EMBEDDINGS=test` and `remoteBindings: false` in `vitest.config.ts` select it.
- `checkVectors` (`src/ai/vectors.ts`) refuses any result that isn't one vector of exactly 1,024 finite, non-zero numbers per text. A bad embedding fails loudly before it is stored or searched.

### Why the question and the passages must use the same model

An embedding is only a position in the model's own "map of meaning". Each model learns its own map: in one model, number 17 might carry "money", and in another it carries something else. Two models give vectors of the same length but on different maps.

Comparing a question embedded by model X with passages embedded by model Y is like comparing GPS coordinates with street addresses. The distance between them is a number, but it means nothing, so the results look random. Nothing errors. You just get confident nonsense.

So every passage is stored with its `embedding_model`, the search compares only passages from the current model, and changing the model means running `npm run embed` again.

## Measuring retrieval

The question set is `evals/retrieval.json`. It has 12 questions, 6 per company: 5 that the policies answer, in the user's own words, and 1 off-topic question. Each answerable question names the document and line that must come back in the top three.

| Command | What it runs |
| --- | --- |
| `npm run eval:retrieval` | The real model (bge-m3) on the dev branches. It loads two eval companies (`eval_company_a` on the shared tier, `eval_company_b` on the enterprise tier) exactly as `npm run embed` does, then asks every question with the tool's own search and threshold. |
| `npm run eval:retrieval:ci` | The same 12 questions with the test embedder, through the real tools (`add_policy_document`, then `search_sales_policy`). This is what CI runs. |

Both scripts score the same way (`evals/score.ts`). Each fails if a number drops below its model's baseline in `evals/retrieval-baseline.json`.

### Results (2026-12-07)

| Model | Found in the top three | Abstained when it should |
| --- | --- | --- |
| `@cf/baai/bge-m3` | **10/10** | **2/2** |
| `test-lexicon-v1` (CI) | 10/10 | 2/2 |

With bge-m3, every expected rule came back **first**, not only in the top three.

### The threshold: 0.5 for bge-m3

The eval prints the two similarities that decide the threshold:

- The highest off-topic similarity was **0.400** ("a good restaurant for our team dinner", nearest to discounts line 4).
- The lowest expected-rule similarity was **0.610** (returns line 8 and credit terms line 6).

Any threshold above 0.400 and at most 0.610 scores full marks.

| Threshold | Found | Abstained | What went wrong |
| --- | --- | --- | --- |
| 0.38 | 10/10 | 1/2 | The restaurant question was answered with a discount rule. |
| **0.50** | **10/10** | **2/2** | Nothing. About 0.1 of room on each side. |
| 0.62 | 8/10 | 2/2 | Two right rules (0.610 and 0.611) were cut off. |

**I kept 0.5, the middle of the window.** The test embedder keeps the book's 0.3, inside its own window of 0.085 to 0.352.

**A note on the test embedder.** Its first run scored 9/10 and 1/2. Its word list treated "new" as "new customer", so "train a new forklift driver" matched a discount rule. It also had no "bill" or "overdue". I fixed both in `src/ai/test-embedder.ts` after seeing the questions. That is fine for a stand-in whose job is to check the wiring in CI. It also means its 10/10 says nothing about quality: the bge-m3 numbers above are the real measurement.

**CI.** `.github/workflows/step-08-tests.yml` runs the type check, then `npm run eval:retrieval:ci`, then the other tests. It needs three repository secrets: `NEON_API_KEY`, `NEON_PROJECT_ID` and `NEON_ENTERPRISE_PROJECT_ID`. To check that the gate really fails, I raised the test threshold to 0.6. The step then failed with "found in the top three dropped: 3/10, baseline 10".

## Search by words beside search by meaning

`evals/product-codes.json` has three questions that name a product only by the code in its name. `npm run eval:product-codes` runs them three ways on `eval_company_a`, with bge-m3:

| Question | Meaning: place (similarity) | Meaning: offered after the threshold | Words | Hybrid |
| --- | --- | --- | --- | --- |
| "Do we stock 4x6?" | 1st (0.480) | nothing, it abstains | 1st | 1st |
| "What does the 48mm cost?" | 1st (0.466) | nothing, it abstains | 1st | 1st |
| "Is 750ml available?" | 1st (0.614) | 1st | 1st | 1st |
| **Offered first** | | **1/3** | **3/3** | **3/3** |

bge-m3 ranks the right product first, but a bare code says too little for it to be sure. Only descriptions are embedded, not names, and the descriptions write "4 by 6 inch" and "48 mm". Search by words matches the code in the name exactly.

**Decision: `find_products` now uses hybrid search**, because the question set shows it helps (1/3 to 3/3).

- Full-text search runs on name and description with Postgres's `english` configuration. It drops stop words and keeps codes like `4x6` whole.
- The two lists are merged by reciprocal rank fusion (`1 / (60 + place)`).
- A product is offered if it matches by words, or by meaning at or above the threshold. Each result says why (`matched_by`).

**Policies stay meaning-only.** Their question set already scores 10/10, so words would add risk without a measured gain.
