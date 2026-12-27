-- 0006: return rules, searchable by meaning (NOTES.md extra 3).
--
-- A manager uploads the company's return-rules document (add_return_rules_document).
-- It is split into passages, one per numbered rule with any lines that
-- continue it, and each passage keeps its first and last line in the
-- document, so an answer can cite "Returns, lines 6-7" and a person can open
-- the document and check. Each passage is embedded with bge-m3 (1,024
-- numbers) and stored here, under the same row-level security as every
-- business table. No separate vector database, so no second place where one
-- company could see another's rules.

create table rule_documents (
  org_id      text        not null check (org_id <> ''),
  document_id text        not null check (document_id ~ '^[a-z0-9-]{1,40}$'),
  title       text        not null check (length(trim(title)) between 1 and 120),
  -- Counts up each time the document is replaced, so a citation can say
  -- which version it came from.
  version     integer     not null default 1 check (version > 0),
  updated_at  timestamptz not null default now(),
  updated_by  text        not null,
  primary key (org_id, document_id)
);

create table rule_passages (
  org_id          text         not null check (org_id <> ''),
  document_id     text         not null,
  first_line      integer      not null check (first_line > 0),
  last_line       integer      not null,
  content         text         not null check (length(trim(content)) between 1 and 2000),
  embedding       vector(1024) not null,
  embedding_model text         not null check (embedding_model <> ''),
  primary key (org_id, document_id, first_line),
  check (last_line >= first_line),
  -- Replacing a document deletes its passages with it.
  foreign key (org_id, document_id) references rule_documents (org_id, document_id) on delete cascade
);

alter table rule_documents enable row level security;
alter table rule_documents force row level security;
create policy tenant_isolation on rule_documents
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table rule_passages enable row level security;
alter table rule_passages force row level security;
create policy tenant_isolation on rule_passages
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Replacing a document: update the document row, delete its passages, insert
-- the new ones, all in one transaction.
grant select, insert, update, delete on rule_documents to stockroom_app;
grant select, insert, delete on rule_passages to stockroom_app;

revoke truncate on rule_documents, rule_passages from current_user;

-- Vector indexes (HNSW, cosine distance), so search stays fast as catalogs
-- and rule documents grow. In a table shared by many companies the index may
-- find other companies' rows first and filter them out after; the search
-- sets hnsw.iterative_scan per transaction so it keeps walking until it has
-- enough of the caller's rows (src/inventory/search.ts).
create index products_description_embedding on products using hnsw (description_embedding vector_cosine_ops);
create index rule_passages_embedding on rule_passages using hnsw (embedding vector_cosine_ops);
