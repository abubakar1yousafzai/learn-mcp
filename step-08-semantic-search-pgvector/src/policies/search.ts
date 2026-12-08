// Search by meaning (book lessons 19.13 to 19.15): the nearest policy
// passages and products to an embedded question, for one company.
//
// Every function here takes a Client that forTenant (src/db/tenant.ts) has
// already opened, with the company set for its transaction, so row-level
// security limits every row to the signed-in company. The org_id in each
// WHERE is a second guard on top of that, never the only one.
import type { Client } from "pg";
import { TEST_MODEL } from "../ai/test-embedder.ts";
import { toPgVector, WORKERS_AI_MODEL } from "../ai/vectors.ts";

// The lowest similarity (1 - cosine distance) a passage needs to be offered.
// Below it the search abstains: the nearest passage to "what is the capital
// of France?" is still *some* rule, and offering it as an answer is worse
// than saying the policies don't cover the question.
// Each model spreads similarities differently, so each has its own value,
// chosen from the question set (npm run eval:retrieval, evals/retrieval.json):
//   bge-m3  off-topic questions reached at most 0.400, and every expected
//           rule scored at least 0.610. 0.5 sits in the middle of that
//           window, about 0.1 from each edge. 0.38 let a restaurant question
//           through; 0.62 lost two right rules. (NOTES.md has the runs.)
//   test    the stand-in's window is 0.085 to 0.352; the book's 0.3 is in it.
// Re-run the question set before changing either, and after any change to
// the policies, the splitter or the model.
export const THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.3,
  [WORKERS_AI_MODEL]: 0.5,
};

export function thresholdFor(model: string): number {
  const threshold = THRESHOLDS[model];
  if (threshold === undefined) throw new Error(`No search threshold for model ${model}.`);
  return threshold;
}

// The hits a tool may offer: only those at or above the threshold. Empty
// means abstain. One function for the tools and the eval
// (scripts/eval-retrieval.ts), so the question set measures the same rule.
export function aboveThreshold<T extends { similarity: number }>(hits: T[], threshold: number): T[] {
  return hits.filter((hit) => hit.similarity >= threshold);
}

// The three nearest passages. ORDER BY the distance itself (not by the
// similarity alias) with a LIMIT, so a vector index can serve it once there
// is one (prompt 8). Only passages from the question's model: vectors from
// two models can't be compared.
export const POLICY_SEARCH_LIMIT = 3;
const POLICY_SEARCH_SQL = `
  select p.document_id, d.title, d.file, p.line, p.content,
         (1 - (p.embedding <=> $2::vector))::float8 as similarity
    from policy_passages p
    join policy_documents d on d.org_id = p.org_id and d.document_id = p.document_id
   where p.org_id = $1 and p.embedding_model = $3
   order by p.embedding <=> $2::vector
   limit $4`;

export type PassageHit = {
  document_id: string;
  title: string;
  file: string;
  line: number;
  content: string;
  similarity: number;
};

// What the search found, before the threshold is applied:
//   found        nearest passages (may all be below the threshold)
//   no_policies  the company has no passages at all
//   stale        it has passages, but from other models: re-embed them
export type PolicySearch =
  | { status: "found"; hits: PassageHit[] }
  | { status: "no_policies" }
  | { status: "stale"; models: string[] };

// With an HNSW index (0011) Postgres may walk the graph first and filter by
// company and model after: in a table shared by many companies, the nearest
// 40 rows could all be someone else's, leaving fewer than LIMIT. pgvector's
// iterative scan keeps walking until enough rows pass the filter. strict_order
// keeps results in exact distance order. Set per transaction (true = local),
// like the tenant. Harmless when the planner uses no index.
async function iterativeScan(db: Client): Promise<void> {
  await db.query("select set_config('hnsw.iterative_scan', 'strict_order', true)");
}

export async function searchPolicies(db: Client, orgId: string, embedding: number[], model: string): Promise<PolicySearch> {
  await iterativeScan(db);
  const { rows } = await db.query<PassageHit>(POLICY_SEARCH_SQL, [orgId, toPgVector(embedding), model, POLICY_SEARCH_LIMIT]);
  if (rows.length > 0) return { status: "found", hits: rows };
  const other = await db.query<{ embedding_model: string }>(
    "select distinct embedding_model from policy_passages where org_id = $1 order by 1",
    [orgId],
  );
  return other.rows.length === 0 ? { status: "no_policies" } : { status: "stale", models: other.rows.map((row) => row.embedding_model) };
}

// ---------------------------------------------------------------- products
//
// Products are found by meaning AND by words, merged (hybrid search, book
// lesson 19.14). The product-code questions (evals/product-codes.json,
// npm run eval:product-codes) showed why: asked "Do we stock 4x6?", bge-m3
// ranks the right product first but at 0.480, below the 0.5 threshold, so
// search by meaning alone abstained on 2 of 3 codes. Search by words finds
// 4x6, 48mm and 750ml exactly, because they are in the product names, and
// names are not embedded (only descriptions are).
//
// Policies stay meaning-only: their question set scores 10/10 without words.
//
//   meaning  the nearest descriptions by cosine distance, as for policies
//   words    Postgres full-text search on name and description. The 'english'
//            configuration drops stop words ("do", "the") and keeps codes
//            like 4x6 and 48mm whole. Any word may match (OR).
//   merged   reciprocal rank fusion: a product scores 1 / (60 + its place) in
//            each list it is in, summed, and the lists are re-ordered by it.
// A product is offered if it matches by words, or by meaning at or above the
// threshold. Nothing offered means abstain.

const CANDIDATES = 20; // from each list, before merging
export const RRF_K = 60; // the usual constant: dampens the gap between places

const PRODUCT_SEARCH_SQL = `
  with meaning as (
    select product_id, row_number() over (order by description_embedding <=> $2::vector) as place
      from products
     where org_id = $1 and description_model = $3
     order by description_embedding <=> $2::vector
     limit $5
  ), words as (
    select product_id,
           row_number() over (order by ts_rank(to_tsvector('english', name || ' ' || coalesce(description, '')),
                                               to_tsquery('english', $4)) desc, product_id) as place
      from products
     where org_id = $1 and $4 <> ''
       and to_tsvector('english', name || ' ' || coalesce(description, '')) @@ to_tsquery('english', $4)
     order by place
     limit $5
  )
  select p.product_id, p.name, c.name as category, p.list_price::float8 as list_price,
         coalesce(p.description, '') as description,
         case when p.description_model = $3 then (1 - (p.description_embedding <=> $2::vector))::float8 end as similarity,
         m.place::int as meaning_place, w.place::int as word_place
    from products p
    join categories c on c.org_id = p.org_id and c.category_id = p.category_id
    left join meaning m on m.product_id = p.product_id
    left join words w on w.product_id = p.product_id
   where p.org_id = $1 and (m.product_id is not null or w.product_id is not null)`;

export type ProductCandidate = {
  product_id: number;
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number | null; // null when the product has no embedding from this model
  meaning_place: number | null; // 1 = nearest by meaning; null = not among the nearest
  word_place: number | null; // 1 = best word match; null = no word matched
};

export type MatchedBy = "meaning" | "words";
export type ProductHit = Omit<ProductCandidate, "meaning_place" | "word_place"> & { matched_by: MatchedBy[] };

export type ProductSearch = { status: "found"; candidates: ProductCandidate[] } | { status: "not_embedded" };

// The user's words as an OR query for to_tsquery: letters and digits only
// (so nothing in the text can be tsquery syntax), at most 20 words.
export function wordQuery(text: string): string {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).slice(0, 20).join(" | ");
}

export async function searchProducts(db: Client, orgId: string, text: string, embedding: number[], model: string): Promise<ProductSearch> {
  await iterativeScan(db);
  const { rows } = await db.query<ProductCandidate>(PRODUCT_SEARCH_SQL, [orgId, toPgVector(embedding), model, wordQuery(text), CANDIDATES]);
  if (!rows.some((row) => row.meaning_place !== null)) {
    // No product embedded with this model: say so, rather than quietly
    // searching by words alone.
    const embedded = await db.query("select 1 from products where org_id = $1 and description_model = $2 limit 1", [orgId, model]);
    if (embedded.rows.length === 0) return { status: "not_embedded" };
  }
  return { status: "found", candidates: rows };
}

// Merges the two lists (reciprocal rank fusion) and keeps what may be
// offered. Pure, so the tool and the experiment rank the same way.
export function mergeProducts(candidates: ProductCandidate[], threshold: number, limit: number): ProductHit[] {
  const scored = candidates.flatMap((candidate) => {
    const byMeaning = candidate.meaning_place !== null && candidate.similarity !== null && candidate.similarity >= threshold;
    const byWords = candidate.word_place !== null;
    if (!byMeaning && !byWords) return [];
    const fused =
      (candidate.meaning_place !== null ? 1 / (RRF_K + candidate.meaning_place) : 0) +
      (candidate.word_place !== null ? 1 / (RRF_K + candidate.word_place) : 0);
    const { meaning_place: _m, word_place: _w, ...product } = candidate;
    const matched_by: MatchedBy[] = [...(byMeaning ? (["meaning"] as const) : []), ...(byWords ? (["words"] as const) : [])];
    return [{ fused, hit: { ...product, matched_by } }];
  });
  return scored
    .sort((x, y) => y.fused - x.fused || x.hit.product_id - y.hit.product_id)
    .slice(0, limit)
    .map((entry) => entry.hit);
}
