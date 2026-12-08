# Step 08 notes

Live URL: https://learn-mcp-step-08.fde-bootcamp.workers.dev/mcp (deployed 2026-12-07, version ca7148b0)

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

## Does the search use a vector index?

**Not at this size, and it should not.** These plans are from `EXPLAIN (ANALYZE)` of the tool's own policy search. It ran as the connector role (`stockroom_app`, so row-level security applied) on the dev branch, for `eval_company_a` with 15 passages.

| | Plan | Time |
| --- | --- | --- |
| No vector index | `Seq Scan on policy_passages` (15 rows kept, 15 of another company removed), then `Sort` (top-N heapsort) | 0.3 ms (7 ms when the cache was cold) |
| With the HNSW index (migration 0011) | The same plan. The planner ignores the index. | 0.3 ms |
| With the index and `enable_seqscan = off` | `Bitmap Index Scan on policy_passages_pkey` (org_id), then sort. Still not HNSW. | 0.2 ms |

Reading 15 rows and sorting them is cheaper than walking a graph. The `org_id` primary key already narrows the search to one company's rows. So the index costs nothing today, and Postgres will start to use it when it pays.

### When the index starts to matter

I measured it on the dev branch with a temporary table that was rolled back. It used 1,024-number vectors on Neon's dev compute, built two ways: random vectors, and vectors clustered around the real bge-m3 passages.

| Rows searched | Exact search (Seq Scan and sort) | With HNSW |
| --- | --- | --- |
| 1,000 | 3 ms | |
| 10,000 | 40 to 45 ms | |
| 30,000 | 117 to 126 ms | **0.6 to 1 ms** (`Index Scan using bench_hnsw`) |

- **Exact search grows in a straight line**, about 4 ms per 1,000 vectors. HNSW stays under a millisecond.
- **Building the index** on 30,000 rows took 21 to 47 seconds. The index is 234 MB, bigger than the table (160 MB), because it stores every vector again plus the graph.
- **It is approximate.** With clustered data and the default `ef_search` (40), 6 of the true 10 nearest came back. At 100 it was 8, and at 400 it was 9. With random vectors (the worst case, where nothing is really close) the top 3 differed completely. **So after adding or tuning the index, re-run `npm run eval:retrieval`.** The question set measures recall, so we don't have to assume it.
- **Rows searched means one company's rows**, because every search filters by `org_id`. A company with a few hundred rules will never need the index. It starts to matter at roughly **10,000 or more passages for one company** (about 40 ms of a 100 to 200 ms answer, because the embedding call to Workers AI takes longer than the search). It also matters when a search can't be narrowed by company first.
- **Filtered searches and HNSW.** The index finds the nearest rows across all companies, then the filter keeps this company's. In a shared table that can leave fewer than 3 rows. The searches therefore set `hnsw.iterative_scan = strict_order` per transaction (`src/policies/search.ts`). With it, pgvector 0.8 keeps walking the graph until enough rows pass the filter.

Migration 0011 adds `hnsw (embedding vector_cosine_ops)` on `policy_passages` and on `products.description_embedding`. It uses the same cosine distance (`<=>`) as the queries, and the index would be ignored otherwise. It is applied on all four databases.

## What 1,000 passages cost

Measured: a passage row is **4.3 KB**. 4.1 KB of that is the vector (1,024 × 4 bytes), and the rule's text averages 94 characters. The HNSW index added about **7.8 KB per row** at 30,000 rows.

| | Per 1,000 passages | Price used |
| --- | --- | --- |
| Neon storage, table | 4.3 MB | |
| Neon storage, HNSW index | about 7.8 MB | |
| **Neon total** | **about 12 MB → about $0.004 a month** | $0.35 per GB-month (Launch and Scale), [neon.com/pricing](https://neon.com/pricing) |
| Workers AI, embedding once | about 30,000 tokens (94 characters is about 25 to 30 tokens) → **about $0.0004**, or about 32 neurons | bge-m3: $0.012 per million input tokens, 1,075 neurons per million tokens, [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| Each question asked | about 20 tokens: about $0.00000024 | the same |

- **The free tiers cover a lot.** Workers AI gives 10,000 neurons a day free, which is about 9 million tokens: roughly 300,000 passages embedded, or hundreds of thousands of questions, every day. Neon's Free plan has 1 GB per project, which is roughly 80,000 passages with their index.
- **Storage costs more than embedding.** Embedding is paid once (and again when the model changes, because every passage must be re-embedded with it). Storage is paid every month. Neon also keeps changed data for its restore window, which is billed separately ($0.20 per GB-month on paid plans).
- The bge-m3 model page shows $0.0118 per million tokens, and the pricing page shows $0.012. The difference doesn't change any estimate here.

## Testing in Claude and ChatGPT (2026-12-08)

Two new accounts on the deployed server, one per client:

| Client | Company | Tier | Policies |
| --- | --- | --- | --- |
| Claude | Xalice's company (A) | shared database | `policies/company-a` (15%) |
| ChatGPT | xBob's company (B) | enterprise, its own Neon project | `policies/company-b` (10%) |

Both were seeded (130 orders) and embedded with bge-m3 on production: 15 passages and 16 products each. I checked each company's rows: they exist only in its own database, with 0 in the other. Screenshots: `claude.png`, `claude-2.png`, `chatgpt.png` and `chatgpt-2.png`.

| Prompt | Claude (A) | ChatGPT (B) | Result |
| --- | --- | --- | --- |
| "How much can I knock off on my own before I need someone's OK?" | 15% (Discounts, line 4); above it the sales manager (line 5); a new customer's first order at most 5% (line 6) | 10% (line 4); above it the owner by email (line 5); no discount on a first order (line 6) | ✅ Cited, each its own rules |
| "What's our policy on employees working from home on Fridays?" | The policies don't cover it; ask HR | Couldn't find a policy; "I don't want to guess" | ✅ Abstained in both |
| "A clinic needs something to keep food cold while it's being delivered" | Nothing built for it; nearest is the takeout container, which won't keep food cold | "No exact match"; takeout container and bubble wrap, neither keeps food cold | ✅ Honest: the sample catalogue has no cold-storage product |
| "Do we stock 4x6?" | Shipping Labels 4x6 (250), product 14 | The same | ✅ Found by words (hybrid search) |
| "What is the biggest discount I can give without asking anyone?" | **15%** | **10%** | ✅ Same question, each company's own rule |

**Finding: the 0.5 threshold is too low for products.** For the cold-food question, `find_products` didn't abstain. Re-running that question with the tool's own search showed why. The five products it offered all passed **by meaning**, at similarity 0.508 to 0.576: Takeout Container 0.576, Receipt Paper Roll 0.575, Bubble Wrap 0.538, Napkins 0.536, Nitrile Gloves 0.508. Two also matched by words. bge-m3 rates any packaging sentence as somewhat close to a delivery question.

The 0.5 was tuned on the **policy** question set. Products have no question set of their own beyond the three product codes. Both models still answered honestly ("nothing keeps food cold"), but only because the tool returned the descriptions for them to read.

The fix is to measure before changing anything: add product questions, including ones the catalogue can't answer, to an eval, and give products their own threshold from it. Not changed yet.

ChatGPT also added web results (shops selling insulated bags) to the product answer. That came from ChatGPT, not from this server.

## Reflection

**What I learned.** The idea of passages was new to me. A document is split into small pieces, here one numbered rule each, and each piece is stored with its document and line number and its own embedding. That is what lets an answer cite "Discounts, line 4", and lets the search say "the policies don't cover this" when no passage is close enough.

**What was hard and how I got past it.** GitHub Actions. The first run failed at startup during a GitHub outage. When it ran, the "All other tests" step failed with two timeouts in the misrouted-database test, because GitHub's runner is slower than my laptop. It wasn't a leak: no assertion failed. We gave that test a longer timeout (and the job a 60-minute limit), and CI went green.

**What I will learn next on my own.** Evals, in more detail: how to write a good question set, how to choose a threshold from it, and how to measure products the way we measured policies.
