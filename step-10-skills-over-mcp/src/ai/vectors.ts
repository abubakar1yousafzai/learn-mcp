// What every embedding must look like, checked in one place for the Worker
// (src/ai/embed.ts) and the embed script (scripts/embed.ts).
//
// Pure TypeScript with no Worker imports, so Node can run it directly
// (imports name the .ts file, as in db/).
import { z } from "zod";

// The real model, on Workers AI. Its vectors have 1,024 numbers, and the
// database column is vector(1024) to match (migration 0010).
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

// Workers AI caps how much one call may carry, so long lists go in batches.
// 20 short passages (one rule each) is far below the limit.
export const EMBED_BATCH_SIZE = 20;

export class EmbeddingError extends Error {
  override name = "EmbeddingError";
}

// bge-m3's answer to { text: [...] } is { shape: [n, 1024], data: [[...], ...] }.
// Only `data` is used; checkVectors decides whether it is good enough.
const bgeM3Output = z.object({ data: z.array(z.array(z.number())) });

export function vectorsFromBgeM3(output: unknown): number[][] {
  const parsed = bgeM3Output.safeParse(output);
  if (!parsed.success) {
    throw new EmbeddingError(`${WORKERS_AI_MODEL} returned no embeddings (expected { data: number[][] }).`);
  }
  return parsed.data.data;
}

// Fails loudly, never quietly. A vector of the wrong length would be refused
// by the vector(1024) column anyway, but only at insert time and with a
// database error; a NaN or a missing vector would be stored and then make
// every search wrong without any error at all. So check before anything is
// stored or searched: one vector per text, each exactly 1,024 finite numbers.
export function checkVectors(vectors: number[][], expectedCount: number, model: string): number[][] {
  if (vectors.length !== expectedCount) {
    throw new EmbeddingError(`${model} returned ${vectors.length} embedding(s) for ${expectedCount} text(s).`);
  }
  vectors.forEach((vector, index) => {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        `${model} returned ${vector.length} numbers for text ${index + 1}; every embedding must have exactly ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    if (!vector.every(Number.isFinite)) {
      throw new EmbeddingError(`${model} returned an embedding with a value that is not a number, for text ${index + 1}.`);
    }
    if (vector.every((value) => value === 0)) {
      // Cosine distance to an all-zero vector is undefined (NaN in pgvector).
      throw new EmbeddingError(`${model} returned an all-zero embedding for text ${index + 1}.`);
    }
  });
  return vectors;
}

// pgvector reads a vector written as text, e.g. '[0.1,0.2,0.3]', which is
// exactly JSON's way of writing an array of numbers. Used as $n::vector.
export function toPgVector(vector: number[]): string {
  return JSON.stringify(vector);
}
