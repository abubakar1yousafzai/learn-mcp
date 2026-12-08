-- 0011: HNSW indexes for search by meaning (book lesson 19.15).
--
-- Without an index, a search reads every passage the company can see,
-- measures its distance to the question and sorts (EXPLAIN shows Seq Scan
-- and "top-N heapsort"). That is exact, and at a few hundred passages it
-- takes a few milliseconds. An HNSW index is a graph of near neighbours: the
-- search walks it towards the question and visits only a small part of the
-- table, so it stays fast at hundreds of thousands of rows. It is
-- approximate: it can, rarely, miss a true nearest passage, which is why the
-- retrieval question set (npm run eval:retrieval) must be re-run after it.
--
-- At today's size Postgres's planner still chooses the sequential scan,
-- because reading 30 rows is cheaper than walking a graph. The index starts
-- to be used, and to matter, as the table grows (NOTES.md has the numbers).
--
-- vector_cosine_ops: the index must use the same distance as the queries
-- (<=>, cosine). An index built for another operator would be ignored.
--
-- One index across all companies, as for every other index here: each
-- search still filters by org_id and embedding_model, and row-level security
-- still applies. Filtering after the index walk can leave fewer than LIMIT
-- rows, so the searches turn on pgvector's iterative scan
-- (src/policies/search.ts), which keeps walking until enough rows pass.
--
-- The defaults (m = 16, ef_construction = 64) are pgvector's recommended
-- starting point. Building on a big table takes a while and memory; then use
-- CREATE INDEX CONCURRENTLY outside a transaction. Here the tables are small.

create index if not exists policy_passages_embedding_hnsw
  on policy_passages using hnsw (embedding vector_cosine_ops);

create index if not exists products_description_embedding_hnsw
  on products using hnsw (description_embedding vector_cosine_ops);
