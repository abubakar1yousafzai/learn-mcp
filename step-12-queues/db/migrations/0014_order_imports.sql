-- 0014: bulk order imports (step 12, Cloudflare Queues).
--
-- bulk_import_orders records an import here, then puts its CSV rows on the
-- learn-mcp-step-12-order-imports queue in messages of 50. The Worker's queue
-- consumer writes the orders later and records what happened to each row in
-- import_rows. get_import_status reads both tables.
--
--   imports      one row per import: who started it, how many rows, and
--                where it stands (queued, running, done, refused, failed).
--   import_rows  one row per CSV row once it is handled: saved (with the
--                order it made) or failed (with the reason).
--
-- import_rows' primary key (org_id, import_id, row_no) is what keeps a retried
-- queue message from making a second order: the consumer claims a row by
-- inserting it in the same transaction as the order, so a second delivery of
-- the same row finds it taken and skips it. Queues deliver at least once, so
-- this is needed, not a nicety.
--
-- Both tables carry org_id and get the same row-level security as every
-- business table (0006), in every tenant database.

create table imports (
  org_id      text        not null check (org_id <> ''),
  import_id   uuid        not null,
  -- The user who started it. The consumer re-checks this user's membership
  -- and role before writing, and get_import_status shows a user only their
  -- own imports.
  user_id     text        not null check (user_id <> ''),
  total_rows  integer     not null check (total_rows between 1 and 1000),
  batches     integer     not null check (batches between 1 and 20),
  status      text        not null default 'queued'
                check (status in ('queued', 'running', 'done', 'refused', 'failed')),
  -- Why an import was refused or failed, in words for the user.
  reason      text        check (reason is null or char_length(reason) between 1 and 500),
  created_at  timestamptz not null default now(),
  finished_at timestamptz,
  primary key (org_id, import_id)
);

-- get_import_status lists a user's latest imports.
create index imports_user_created_idx on imports (org_id, user_id, created_at desc);

create table import_rows (
  org_id    text    not null check (org_id <> ''),
  import_id uuid    not null,
  -- The row's number in the CSV, counting from 1 after the header.
  row_no    integer not null check (row_no between 1 and 1000),
  status    text    not null check (status in ('saved', 'failed')),
  -- The order a saved row made; null for a failed row.
  order_id  integer,
  -- Why a failed row was not saved; null for a saved row.
  reason    text    check (reason is null or char_length(reason) between 1 and 300),
  primary key (org_id, import_id, row_no),
  foreign key (org_id, import_id) references imports (org_id, import_id),
  foreign key (org_id, order_id) references orders (org_id, order_id),
  check ((status = 'saved' and order_id is not null and reason is null)
      or (status = 'failed' and order_id is null and reason is not null))
);

-- The same row-level security as every business table (0006).
alter table imports enable row level security;
alter table imports force row level security;
create policy tenant_isolation on imports
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table import_rows enable row level security;
alter table import_rows force row level security;
create policy tenant_isolation on import_rows
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The tool inserts an import and the consumer updates its status. A row is
-- written once, already saved or failed, and never changed. No DELETE: an
-- import's record stays, like the orders it made.
grant select, insert, update on imports to stockroom_app;
grant select, insert on import_rows to stockroom_app;

revoke truncate on imports, import_rows from current_user;
