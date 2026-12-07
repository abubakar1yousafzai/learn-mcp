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
