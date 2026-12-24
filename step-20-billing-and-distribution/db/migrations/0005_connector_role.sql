-- 0005: the connector role, the only role the Worker connects as.
--
-- Two roles from here on:
--   neondb_owner   owns the tables and runs migrations and seeds. Never given
--                  to the Worker.
--   stockroom_app  the connector. It reads and writes business rows and
--                  nothing else: it can't create, alter or drop anything, and
--                  it has no BYPASSRLS, so row-level security (prompt 6) binds
--                  it.
--
-- Why SQL and not the Neon console: a role made in the console, the API or
-- `neon roles create` joins neon_superuser, which carries BYPASSRLS and skips
-- every policy. A role made with CREATE ROLE gets only what is granted below.
--
-- No password here: this file is in a public repo. Set it by hand once, on
-- the production branch, in Neon's SQL editor:
--   ALTER ROLE stockroom_app WITH PASSWORD '<a long random value>';
-- Branches made from that branch copy the role and its password. The tests
-- give the role a random password on their own branch.

-- Neon branches copy roles, so the role may already exist (a branch made
-- after this ran elsewhere). If it does, it must be the plain role this file
-- makes: one made by hand in the console would carry neon_superuser and
-- BYPASSRLS, and the owner can't strip those (only a superuser may change
-- SUPERUSER or BYPASSRLS, even to turn them off). So stop and say why,
-- rather than run the Worker as a role that skips every policy.
do $$
declare
  existing record;
begin
  select r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
         exists (
           select 1 from pg_auth_members m
           join pg_roles g on g.oid = m.roleid
           where m.member = r.oid and g.rolname = 'neon_superuser'
         ) as in_neon_superuser
    into existing
    from pg_roles r
   where r.rolname = 'stockroom_app';

  if not found then
    create role stockroom_app
      login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
  elsif existing.rolsuper or existing.rolbypassrls or existing.rolcreaterole
        or existing.rolcreatedb or existing.in_neon_superuser then
    raise exception 'stockroom_app already exists with powers it must not have (superuser, BYPASSRLS, CREATEROLE, CREATEDB or neon_superuser). It was probably made in the Neon console. Drop it and run the migrations again.';
  end if;
end
$$;

-- No new objects in the public schema from anyone but the owner. PostgreSQL
-- 15 and later already default to this; saying it keeps it true everywhere.
revoke create on schema public from public;

-- Reach the business tables, and only these.
grant usage on schema public to stockroom_app;

-- Read every business table: the read tools need all five.
grant select on categories, customers, products, orders, order_items to stockroom_app;

-- Write only where a tool writes: create_order adds an order and its lines.
-- No UPDATE, DELETE or TRUNCATE. A later step grants more, in its own
-- migration, when one of its tools needs it.
grant insert on orders, order_items to stockroom_app;

-- compare_designs reads Stockroom's flat sample spreadsheet. It has no org_id
-- (it is shared sample data, not any company's rows), so it is read only and
-- the only staging table the connector can see.
grant usage on schema staging to stockroom_app;
grant select on staging.flat_sales to stockroom_app;

-- Not granted, on purpose: schema_migrations (the runner's record), the other
-- staging tables, and any table a later migration adds. Grants are explicit,
-- table by table, so a new table is invisible to the Worker until a migration
-- says otherwise.
