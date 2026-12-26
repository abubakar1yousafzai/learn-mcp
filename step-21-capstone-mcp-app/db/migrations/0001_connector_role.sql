-- 0001: the connector role, the only role the Worker connects as.
--
-- Stockroom Inventory starts on a new Neon project, so its migrations start
-- again at 0001. Two roles:
--   neondb_owner   owns the tables and runs migrations and seeds. Never given
--                  to the Worker.
--   stockroom_app  the connector. It reads and writes business rows and
--                  nothing else: it can't create, alter or drop anything, and
--                  it has no BYPASSRLS, so row-level security binds it.
--
-- Why SQL and not the Neon console: a role made in the console, the API or
-- `neon roles create` joins neon_superuser, which carries BYPASSRLS and skips
-- every policy. A role made with CREATE ROLE gets only what is granted.
--
-- No password here: this file is in a public repo. Set it by hand once per
-- branch, in Neon's SQL editor:
--   ALTER ROLE stockroom_app WITH PASSWORD '<a long random value>';
-- Branches made from a branch copy the role and its password. The tests give
-- the role a random password on their own branch.

-- Neon branches copy roles, so the role may already exist. If it does, it
-- must be the plain role this file makes: one made in the console would carry
-- neon_superuser and BYPASSRLS, which the owner can't strip. So stop and say
-- why, rather than run the Worker as a role that skips every policy.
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

-- The connector may reach the public schema. Each table is granted to it, one
-- by one, by the migration that makes the table, so a new table is invisible
-- to the Worker until a migration says otherwise.
grant usage on schema public to stockroom_app;

-- A SECURITY DEFINER function runs with its owner's rights, and the owner has
-- BYPASSRLS on Neon, so one the connector could call would read every
-- company's rows. Functions are executable by everyone by default; from now
-- on, functions this owner creates are not, unless a migration grants it.
alter default privileges revoke execute on functions from public;
