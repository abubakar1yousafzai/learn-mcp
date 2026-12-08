-- 0008: an enterprise row must name its database (fixes 0007).
--
-- 0007's check let ('enterprise', NULL) through. A CHECK constraint fails
-- only when its expression is FALSE; when it is NULL, the row is accepted.
-- `NULL ~ '^HYPERDRIVE_...'` is NULL, so the whole OR came out NULL, not
-- FALSE. The Worker refused such a row anyway (src/db/router.ts), but the
-- table should never hold it. test/tenant-router.test.ts caught this.
--
-- 0007 has already run on every database, and the runner refuses a changed
-- file, so the fix is a new migration. No row breaks it: the Worker's role
-- can't write this table, and no enterprise row exists without a binding.

alter table tenants drop constraint tenants_binding_matches_tier;
alter table tenants add constraint tenants_binding_matches_tier check (
  (tier = 'shared' and database_binding is null)
  or (tier = 'enterprise' and database_binding is not null and database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
);
