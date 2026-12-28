// Search by meaning (NOTES.md extra 3): the thresholds, and the product
// catalog search. Return-rule search is in src/inventory/rules.ts.
//
// Every query runs in the transaction forTenant opened, so row-level security
// limits it to the signed-in company; org_id in each WHERE is the second guard.
import type { DbClient } from "../db/tenant.ts";
import { TEST_MODEL } from "../ai/test-embedder.ts";
import { WORKERS_AI_MODEL } from "../ai/vectors.ts";

// The lowest similarity (1 - cosine distance) a passage or product needs to
// be offered. Below it the search abstains: the nearest rule to "how do I
// train a forklift driver?" is still *some* rule, and offering it as the
// answer is worse than saying the rules don't cover it.
//
// Rules and products have their own: a product's text is a short name and
// description, so unrelated products sit closer to any question than
// unrelated rule passages do.
//   bge-m3  measured on 2026-12-28 with npm run eval:threshold (the question
//           set plus the verification cases, VERIFICATION.md M1):
//             rules     right answers at least 0.572, off-topic at most 0.392: 0.5
//             products  right answers at least 0.612, off-topic at most 0.524
//                       ("umbrellas" found Paper napkins at 0.524): 0.57
//           Rerun it when the sample data, catalogText or the model changes.
//   test    the stand-in embedder (src/ai/test-embedder.ts), 0.3 as in the
//           book for both; CI's question set (test/retrieval-eval.test.ts)
//           checks it.
export type SearchKind = "rules" | "products";

export const THRESHOLDS: Record<string, Record<SearchKind, number>> = {
  [TEST_MODEL]: { rules: 0.3, products: 0.3 },
  [WORKERS_AI_MODEL]: { rules: 0.5, products: 0.57 },
};

export function thresholdFor(model: string, kind: SearchKind): number {
  const threshold = THRESHOLDS[model]?.[kind];
  if (threshold === undefined) throw new Error(`No ${kind} search threshold for model ${model}.`);
  return threshold;
}

export function aboveThreshold<T extends { similarity: number }>(hits: T[], threshold: number): T[] {
  return hits.filter((hit) => hit.similarity >= threshold);
}

// ------------------------------------------------------------------ products
//
// Products are found three ways, merged:
//   sku      the exact code ("GLV-100"), always first
//   words    Postgres full-text search on SKU, name and description. Codes and
//            sizes ("48mm", "50m") are found exactly, which meaning alone can
//            miss (step 20's product-code questions showed bge-m3 ranking
//            "4x6" right but below the threshold)
//   meaning  the nearest catalog embeddings, at or above the threshold
// Merged by reciprocal rank fusion: a product scores 1 / (60 + its place) in
// each list, summed. Nothing offered means abstain.

const CANDIDATES = 20;
export const RRF_K = 60;

export type ProductCandidate = {
  sku: string;
  name: string;
  description: string | null;
  unit: string;
  on_hand: number;
  reorder_point: number;
  similarity: number | null;
  meaning_place: number | null;
  word_place: number | null;
  sku_match: boolean;
};

// Words too common to say what a product is. Postgres' 'simple' text search
// keeps every word, so without this "printer paper and labels" would match
// any product whose description says "and", and the search could never
// abstain.
const COMMON_WORDS = new Set(
  ("a an and or the of to in on for at by is are be was with from that this it its as into " +
    "some something any anything my our we i you your can do does what how which who need want get").split(" "),
);

// The user's words as an OR query for to_tsquery: letters and digits only
// (so nothing typed can be tsquery syntax), common words dropped, at most 20.
export function wordQuery(text: string): string {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((word) => !COMMON_WORDS.has(word))
    .slice(0, 20)
    .join(" | ");
}

const DOCUMENT = `to_tsvector('simple', p.sku || ' ' || p.name || ' ' || coalesce(p.description, ''))`;

export async function productCandidates(
  db: DbClient,
  orgId: string,
  text: string,
  vector: string,
  model: string,
): Promise<ProductCandidate[]> {
  await db.query("select set_config('hnsw.iterative_scan', 'strict_order', true)");
  const { rows } = await db.query<ProductCandidate>(
    `with meaning as (
       select p.product_id, row_number() over (order by p.description_embedding <=> $2::vector) as place
         from products p
        where p.org_id = $1 and p.active and p.description_model = $3
        order by p.description_embedding <=> $2::vector
        limit $5
     ), words as (
       select p.product_id, row_number() over (order by ts_rank(${DOCUMENT}, to_tsquery('simple', $4)) desc, p.product_id) as place
         from products p
        where p.org_id = $1 and p.active and $4 <> '' and ${DOCUMENT} @@ to_tsquery('simple', $4)
        order by place
        limit $5
     )
     select p.sku, p.name, p.description, p.unit, s.on_hand, p.reorder_point,
            case when p.description_model = $3
                 then (1 - (p.description_embedding <=> $2::vector))::float8 end as similarity,
            m.place::int as meaning_place, w.place::int as word_place,
            (upper(trim($6)) = p.sku) as sku_match
       from products p
       join stock_levels s on s.org_id = p.org_id and s.product_id = p.product_id
       left join meaning m on m.product_id = p.product_id
       left join words w on w.product_id = p.product_id
      where p.org_id = $1 and p.active
        and (m.product_id is not null or w.product_id is not null or upper(trim($6)) = p.sku)`,
    [orgId, vector, model, wordQuery(text), CANDIDATES, text],
  );
  return rows;
}

export type MatchedBy = "sku" | "words" | "meaning";
export type RankedProduct = Omit<ProductCandidate, "meaning_place" | "word_place" | "sku_match"> & { matched_by: MatchedBy[] };

// Pure, so the tool and the question set rank the same way.
export function mergeProducts(candidates: ProductCandidate[], threshold: number, limit: number): RankedProduct[] {
  const scored = candidates.flatMap((c) => {
    const byMeaning = c.meaning_place !== null && c.similarity !== null && c.similarity >= threshold;
    const byWords = c.word_place !== null;
    if (!byMeaning && !byWords && !c.sku_match) return [];
    const fused =
      (c.sku_match ? 1 : 0) +
      (byMeaning ? 1 / (RRF_K + c.meaning_place!) : 0) +
      (byWords ? 1 / (RRF_K + c.word_place!) : 0);
    const matched_by: MatchedBy[] = [
      ...(c.sku_match ? (["sku"] as const) : []),
      ...(byWords ? (["words"] as const) : []),
      ...(byMeaning ? (["meaning"] as const) : []),
    ];
    const { meaning_place: _m, word_place: _w, sku_match: _s, ...product } = c;
    return [{ fused, product: { ...product, matched_by } }];
  });
  return scored
    .sort((x, y) => y.fused - x.fused || x.product.sku.localeCompare(y.product.sku))
    .slice(0, limit)
    .map((entry) => entry.product);
}
