-- 0007: which tier each company is on, and which database holds its data
-- (TENANCY.md, section 3).
--
--   tier              'shared'     shared tables with row-level security
--                     'enterprise' its own Neon database
--   database_binding  the Hyperdrive binding of that database. NULL for the
--                     shared tier (it uses the shared HYPERDRIVE binding).
--                     The Worker also checks it against the fixed list in
--                     db/databases.ts, so a row can only name a database the
--                     code knows.
--
-- The table is read in the shared database only. Every company starts on
-- the shared tier, so a company with no row here is shared-tier.
--
-- This file also runs on every dedicated database (the same numbered
-- migrations everywhere), where the table stays empty and unused. One set of
-- migrations is simpler to keep right than two.

create table tenants (
  org_id           text primary key,
  tier             text not null check (tier in ('shared', 'enterprise')),
  database_binding text,
  updated_at       timestamptz not null default now(),
  -- Shared means no binding; enterprise means a binding that looks like one.
  constraint tenants_binding_matches_tier check (
    (tier = 'shared' and database_binding is null)
    or (tier = 'enterprise' and database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
  )
);

-- The same row-level security as every business table (0006): a transaction
-- sees only the row of the company it set, so even this table can't tell one
-- company where another one lives.
alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_isolation on tenants
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Worker only reads its own row. Moving a company between tiers is an
-- operator's job (npm run db:tenant), done as the owner, never by a tool.
grant select on tenants to stockroom_app;

-- As in 0006: no one empties it by accident.
revoke truncate on tenants from current_user;
