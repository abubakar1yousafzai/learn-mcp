// Embeddings from your machine, for the owner-run scripts (db:seed).
//
//   real   bge-m3 through Workers AI's REST API: the same model the Worker
//          reaches through its AI binding, so rows embedded here and
//          questions embedded there are comparable
//   --test the test embedder (src/ai/test-embedder.ts): no network, for a
//          branch the tests or a quick look use
//
// The REST call needs .env.ai (git-ignored, see .env.example):
//   WORKERS_AI_ACCOUNT_ID  your Cloudflare account id
//   WORKERS_AI_API_TOKEN   a token with Workers AI Read and Edit only
// Deliberately not CLOUDFLARE_API_TOKEN: the CLI picks that name up from the
// environment and would deploy with it too.
import { TEST_MODEL, testEmbedAll } from "../src/ai/test-embedder.ts";
import { checkVectors, EMBED_BATCH_SIZE, EmbeddingError, vectorsFromBgeM3, WORKERS_AI_MODEL } from "../src/ai/vectors.ts";
import type { SeedEmbedder } from "../db/seed.ts";

async function embedWithWorkersAi(texts: string[]): Promise<number[][]> {
  const accountId = process.env.WORKERS_AI_ACCOUNT_ID ?? "";
  const token = process.env.WORKERS_AI_API_TOKEN ?? "";
  if (!/^[0-9a-f]{32}$/.test(accountId) || token === "") {
    console.error("WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN must be set in .env.ai (see .env.example), or pass --test.");
    process.exit(1);
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${WORKERS_AI_MODEL}`;
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch, truncate_inputs: false }),
    });
    const body = (await response.json().catch(() => null)) as { success?: boolean; result?: unknown; errors?: { message?: string }[] } | null;
    if (!response.ok || body?.success !== true) {
      const reasons = body?.errors?.map((error) => error.message).join("; ") || "no details";
      throw new EmbeddingError(`Workers AI answered ${response.status}: ${reasons}`);
    }
    vectors.push(...checkVectors(vectorsFromBgeM3(body.result), batch.length, WORKERS_AI_MODEL));
  }
  return vectors;
}

export function embedder(useTestEmbedder: boolean): SeedEmbedder {
  if (useTestEmbedder) return { model: TEST_MODEL, embed: async (texts) => checkVectors(testEmbedAll(texts), texts.length, TEST_MODEL) };
  return { model: WORKERS_AI_MODEL, embed: async (texts) => (texts.length === 0 ? [] : embedWithWorkersAi(texts)) };
}
