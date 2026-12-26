-- 0002: which tier each company is on (NOTES.md, "Tenants and roles").
--
-- Every Stockroom Inventory company is on the shared tier: shared tables with
-- row-level security. The enterprise tier (a dedicated Neon database) was left
-- out of the design, but the table keeps the tier column and the tenant router
-- (src/db/router.ts) still reads it, so adding an enterprise database later is
-- a new binding and a row, not a redesign. Until then a row naming a database
-- the Worker doesn't have is refused, never sent to the shared one.
--
--   tier              'shared'     shared tables with row-level security
--                     'enterprise' its own Neon database (none configured)
--   database_binding  the Hyperdrive binding of that database. NULL for the
--                     shared tier.
--
-- A company with no row here is shared-tier.
--
-- Row-level security, here and on every business table:
--   ENABLE turns the policy on, FORCE applies it to the table's owner too.
--   USING says which rows a query may see, update or delete; WITH CHECK which
--   rows it may write. Both compare org_id with the company set for the
--   transaction:
--     select set_config('app.tenant_id', '<org id>', true);  -- true = this transaction only
--   src/db/tenant.ts does that for every tool call, from the verified token.
--   With no company set, current_setting(..., true) is NULL, `org_id = NULL`
--   is never true, and a query sees no rows and may write none (fails closed).
--   On Neon neondb_owner has BYPASSRLS, which skips policies even with FORCE;
--   the Worker's role, stockroom_app, has none (test/roles.test.ts).

create table tenants (
  org_id           text primary key check (org_id <> ''),
  tier             text not null check (tier in ('shared', 'enterprise')),
  database_binding text,
  updated_at       timestamptz not null default now(),
  -- Shared means no binding; enterprise means a binding that looks like one.
  -- "is not null" matters: a CHECK passes when its expression is NULL.
  constraint tenants_binding_matches_tier check (
    (tier = 'shared' and database_binding is null)
    or (tier = 'enterprise' and database_binding is not null and database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
  )
);

alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_isolation on tenants
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Worker only reads its own row. Moving a company between tiers is an
-- operator's job (npm run db:tenant), done as the owner, never by a tool.
grant select on tenants to stockroom_app;

-- TRUNCATE empties a table without looking at a row, so no policy applies.
-- The connector never has it; take it from the owner too.
revoke truncate on tenants from current_user;
