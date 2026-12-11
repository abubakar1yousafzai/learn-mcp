// embed(): text in, embeddings out, for the Worker's tools.
//
// The EMBEDDINGS variable picks the embedder:
//   "workers-ai"  bge-m3 through the AI binding (cloudflare.config.ts). Production
//                 and `npm run dev`.
//   "test"        test-lexicon-v1 (src/ai/test-embedder.ts), with no network.
//                 Set by vitest.config.ts for unit tests and CI.
//
// Every result says which model made it. Passages are stored with that name,
// and a search compares a question's embedding only with passages from the
// same model: vectors from two different models are not comparable, even
// when both have 1,024 numbers (see NOTES.md).
//
// Every vector is checked (checkVectors) before anyone stores or searches
// with it, so a wrong-sized or broken embedding fails here, loudly.
import { env } from "cloudflare:workers";
import { TEST_MODEL, testEmbedAll } from "./test-embedder.ts";
import { checkVectors, EMBED_BATCH_SIZE, EmbeddingError, vectorsFromBgeM3, WORKERS_AI_MODEL } from "./vectors.ts";

export { EmbeddingError } from "./vectors.ts";

export type Embeddings = { model: string; vectors: number[][] };

export type Embedder = "workers-ai" | "test";

// Read on every call, not at module load, so a test can switch it.
export function currentEmbedder(): Embedder {
  const name: string = env.EMBEDDINGS;
  if (name === "workers-ai" || name === "test") return name;
  throw new EmbeddingError(`EMBEDDINGS is "${name}"; it must be "workers-ai" or "test" (cloudflare.config.ts).`);
}

// The model name stored beside each embedding made by the current embedder.
export function currentModel(): string {
  return currentEmbedder() === "test" ? TEST_MODEL : WORKERS_AI_MODEL;
}

export async function embed(texts: string[]): Promise<Embeddings> {
  if (texts.length === 0) return { model: currentModel(), vectors: [] };
  if (texts.some((text) => text.trim() === "")) throw new EmbeddingError("Can't embed empty text.");

  if (currentEmbedder() === "test") {
    return { model: TEST_MODEL, vectors: checkVectors(testEmbedAll(texts), texts.length, TEST_MODEL) };
  }

  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
    // truncate_inputs false: a text too long for the model is an error, not
    // a silently shortened passage whose embedding misses its end.
    const output = await env.AI.run(WORKERS_AI_MODEL, { text: batch, truncate_inputs: false });
    vectors.push(...checkVectors(vectorsFromBgeM3(output), batch.length, WORKERS_AI_MODEL));
  }
  return { model: WORKERS_AI_MODEL, vectors };
}
