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
// Each model spreads similarities differently, so each has its own value.
// The book's starting points; prompt 7 tunes bge-m3's from the question set.
export const THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.3,
  [WORKERS_AI_MODEL]: 0.5,
};

export function thresholdFor(model: string): number {
  const threshold = THRESHOLDS[model];
  if (threshold === undefined) throw new Error(`No search threshold for model ${model}.`);
  return threshold;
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

export async function searchPolicies(db: Client, orgId: string, embedding: number[], model: string): Promise<PolicySearch> {
  const { rows } = await db.query<PassageHit>(POLICY_SEARCH_SQL, [orgId, toPgVector(embedding), model, POLICY_SEARCH_LIMIT]);
  if (rows.length > 0) return { status: "found", hits: rows };
  const other = await db.query<{ embedding_model: string }>(
    "select distinct embedding_model from policy_passages where org_id = $1 order by 1",
    [orgId],
  );
  return other.rows.length === 0 ? { status: "no_policies" } : { status: "stale", models: other.rows.map((row) => row.embedding_model) };
}

// Products by meaning, from their one-sentence descriptions.
const PRODUCT_SEARCH_SQL = `
  select p.product_id, p.name, c.name as category, p.list_price::float8 as list_price, p.description,
         (1 - (p.description_embedding <=> $2::vector))::float8 as similarity
    from products p
    join categories c on c.org_id = p.org_id and c.category_id = p.category_id
   where p.org_id = $1 and p.description_model = $3
   order by p.description_embedding <=> $2::vector
   limit $4`;

export type ProductHit = {
  product_id: number;
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
};

export type ProductSearch = { status: "found"; hits: ProductHit[] } | { status: "not_embedded" };

export async function searchProducts(
  db: Client,
  orgId: string,
  embedding: number[],
  model: string,
  limit: number,
): Promise<ProductSearch> {
  const { rows } = await db.query<ProductHit>(PRODUCT_SEARCH_SQL, [orgId, toPgVector(embedding), model, limit]);
  return rows.length === 0 ? { status: "not_embedded" } : { status: "found", hits: rows };
}
