-- 0010: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Each company's sales policies are split into passages, one per numbered
-- rule, and each passage is stored with its document and line number (so an
-- answer can cite "Discounts, line 7") and its embedding: 1,024 numbers from
-- the bge-m3 model on Workers AI, where texts with a similar meaning get
-- similar numbers. Products get a one-sentence description and an embedding
-- of it, so they can be found by meaning too.
--
-- Everything lives in the company's own database (shared or dedicated),
-- under the same forced row-level security as every business table (0006),
-- read and written through forTenant. No separate vector database, so no
-- second place where one company could see another's documents.

-- pgvector adds the vector type and the distance operators (<=> is cosine
-- distance). An extension belongs to one database, so db:migrate:all
-- enables it in every tenant database.
create extension if not exists vector;

-- One row per policy document of a company.
--   document_id  a short slug, e.g. discounts; the company is part of the key,
--                so two companies may each have their own "discounts"
--   file         the file the passages were cut from, e.g. discounts.md
--   updated_by   the user id of the admin who loaded it, or "embed-script"
create table policy_documents (
  org_id      text        not null check (org_id <> ''),
  document_id text        not null check (document_id ~ '^[a-z0-9-]{1,40}$'),
  title       text        not null check (length(trim(title)) between 1 and 120),
  file        text        not null check (length(trim(file)) between 1 and 120),
  updated_at  timestamptz not null default now(),
  updated_by  text        not null,
  primary key (org_id, document_id)
);

-- One row per passage (one rule).
--   line             the rule's line number in the file, counting the title
--                    and blank lines, so a person can open the file and check
--   embedding        vector(1024): the column must match the model's output
--                    exactly, or inserts fail
--   embedding_model  which model made the embedding. Search reads only rows
--                    from the current model, because vectors from two models
--                    can't be compared; a model change means re-embedding.
-- org_id sits on the same row as the embedding, so a search can filter by
-- company and order by distance in one step (lesson 19.13: a filter applied
-- after a join can return fewer rows than asked for).
create table policy_passages (
  org_id          text         not null check (org_id <> ''),
  document_id     text         not null,
  line            integer      not null check (line > 0),
  content         text         not null check (length(trim(content)) between 1 and 2000),
  embedding       vector(1024) not null,
  embedding_model text         not null check (embedding_model <> ''),
  primary key (org_id, document_id, line),
  -- Replacing a document deletes its passages with it.
  foreign key (org_id, document_id) references policy_documents (org_id, document_id)
    on delete cascade
);

-- The same row-level security as every business table (0006): a query sees,
-- and may write, only the rows of the company set for its transaction.
alter table policy_documents enable row level security;
alter table policy_documents force row level security;
create policy tenant_isolation on policy_documents
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table policy_passages enable row level security;
alter table policy_passages force row level security;
create policy tenant_isolation on policy_passages
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Worker reads both tables for search, and an admin's add_policy_document
-- replaces a document: upsert the document, delete its old passages, insert
-- the new ones.
grant select, insert, update, delete on policy_documents to stockroom_app;
grant select, insert, delete on policy_passages to stockroom_app;

revoke truncate on policy_documents, policy_passages from current_user;

-- Products: a plain description, and its embedding.
--   description_model  which model made description_embedding (as above)
-- stockroom_app already has SELECT on products, which covers new columns.
-- It gets no UPDATE: only the owner-run embed script writes embeddings.
alter table products
  add column description           text check (length(trim(description)) between 1 and 500),
  add column description_embedding vector(1024),
  add column description_model     text,
  -- An embedding without its model name could never be searched safely.
  add constraint products_embedding_has_model
    check ((description_embedding is null) = (description_model is null));

-- One sentence per sample product, matched by name. This deliberately runs
-- for every company at once (each company's catalogue was copied from the
-- same sample), so it needs the owner's BYPASSRLS (0006 explains it). Without
-- it, row-level security would hide every row and the update would quietly
-- change nothing, so stop instead.
do $$
begin
  if not (select rolbypassrls from pg_roles where rolname = current_user) then
    raise exception 'Run this migration as the database owner (neondb_owner): it fills product descriptions for every company and needs BYPASSRLS.';
  end if;
end
$$;

update products p
set description = d.description
from (values
  ('Bubble Wrap Roll 50m',        'A 50-metre roll of air-cushion bubble wrap that protects fragile items in boxes during shipping.'),
  ('Compostable Lid (50)',        'A pack of 50 plant-based lids that fit paper coffee cups and break down in commercial compost.'),
  ('Industrial Floor Scrubber',   'A walk-behind machine that scrubs and dries large floors in warehouses, shops and factories.'),
  ('Kraft Mailer Box (Large)',    'A large brown cardboard box that folds flat and is used to post clothing, books and bulky orders.'),
  ('Kraft Mailer Box (Small)',    'A small brown cardboard box that folds flat and is used to post jewellery, cosmetics and small orders.'),
  ('Microfiber Cloth (10)',       'A pack of 10 soft reusable cloths that wipe dust and spills from counters, glass and screens without scratching.'),
  ('Multi-Surface Cleaner 5L',    'A 5-litre refill of general cleaning liquid for floors, counters, tables and bathrooms.'),
  ('Napkins 2-ply (500)',         'A pack of 500 soft two-layer paper napkins for cafes, restaurants and catering.'),
  ('Nitrile Gloves (100)',        'A box of 100 disposable latex-free gloves that protect hands when cleaning, handling food or chemicals.'),
  ('Packing Tape 48mm',           'A roll of strong 48 mm clear tape for sealing cardboard boxes before shipping.'),
  ('Paper Coffee Cup 12oz (50)',  'A pack of 50 disposable 12-ounce paper cups for hot drinks such as coffee and tea to go.'),
  ('Printer Paper A4 (500)',      'A ream of 500 white A4 sheets for everyday office printing and copying.'),
  ('Receipt Paper Roll (20)',     'A box of 20 thermal paper rolls for till printers and card machines that print customer receipts.'),
  ('Shipping Labels 4x6 (250)',   'A pack of 250 self-adhesive 4 by 6 inch labels for printing courier and postage addresses.'),
  ('Takeout Container 750ml (25)','A pack of 25 lidded 750 ml food containers for takeaway meals and leftovers.'),
  ('Trash Bags 120L (50)',        'A roll of 50 heavy-duty 120-litre bin bags for large rubbish bins in kitchens, offices and warehouses.')
) as d (name, description)
where p.name = d.name;
