-- 0006: row-level security on every business table (book lessons 19.8, 19.9).
--
-- The database itself now keeps each company's rows apart. A query sees, and
-- may write, only rows whose org_id equals the company set for its
-- transaction:
--   select set_config('app.tenant_id', '<org id>', true);   -- true = this transaction only
-- src/db/tenant.ts does that for every tool call (forTenant), with the company
-- from the verified token.
--
-- Fails closed: with no company set, current_setting('app.tenant_id', true)
-- is NULL, `org_id = NULL` is never true, and a query sees no rows and may
-- write none.
--
-- ENABLE turns the policies on. FORCE applies them to the tables' owner too,
-- so a script running as the owner can't skip them by accident. One caveat
-- on Neon: neondb_owner has BYPASSRLS (from neon_superuser), and BYPASSRLS
-- skips policies even with FORCE. The owner scripts still set the company
-- (db/seed.ts), so they keep working for an owner without BYPASSRLS. The
-- Worker's role, stockroom_app, has no BYPASSRLS (test/roles.test.ts).
--
-- One policy per table, for every role (TO public), for every command (FOR
-- ALL):
--   USING       which existing rows a query may see, update or delete;
--   WITH CHECK  which rows it may insert, or turn a row into by an update.
-- Both say the same thing, so a company can neither read another's rows nor
-- write a row in another's name.
--
-- A later migration that reads or writes business rows must set the company
-- first, the same way (select set_config('app.tenant_id', ..., true);), or
-- run as a role with BYPASSRLS on purpose and say so.

alter table categories enable row level security;
alter table categories force row level security;
create policy tenant_isolation on categories
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table customers enable row level security;
alter table customers force row level security;
create policy tenant_isolation on customers
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table products enable row level security;
alter table products force row level security;
create policy tenant_isolation on products
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table orders enable row level security;
alter table orders force row level security;
create policy tenant_isolation on orders
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table order_items enable row level security;
alter table order_items force row level security;
create policy tenant_isolation on order_items
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Lesson 19.10: what row-level security doesn't cover.

-- TRUNCATE empties a table without looking at a single row, so no policy
-- applies to it. The connector never had it (0005). Take it from the owner
-- too: emptying a table for every company should take a deliberate GRANT
-- first, never one mistyped command.
revoke truncate on categories, customers, products, orders, order_items, staging.flat_sales from current_user;

-- A SECURITY DEFINER function runs with its owner's rights, and the owner
-- has BYPASSRLS here, so one the connector could call would read every
-- company's rows. Functions are executable by everyone by default; from now
-- on, functions this owner creates are not, unless a migration grants it.
-- (There are no such functions today; test/data-matrix.test.ts checks that
-- the connector can reach none, nor a view without security_invoker, nor a
-- materialized view, both of which also read with their owner's rights.)
alter default privileges revoke execute on functions from public;
