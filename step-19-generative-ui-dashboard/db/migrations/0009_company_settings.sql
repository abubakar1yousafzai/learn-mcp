-- 0009: each company's own settings (book lesson 19.11).
--
-- One row per company, in the company's own database (shared or dedicated),
-- read and written through forTenant like every business table. Workers KV
-- holds a 60-second copy (src/settings/settings.ts); this table is the truth.
--
-- No shared default row: a company that has never saved its settings has no
-- row, and get_company_settings says so plainly instead of quietly showing
-- another company's or a made-up value.
--
--   currency                 ISO 4217 code, e.g. USD, PKR, EUR
--   fiscal_year_start_month  1 (January) to 12 (December)
--   sales_threshold          an order at or above this total counts as a
--                            large sale, in the company's currency
--   updated_by               the user id of the admin who last saved it

create table company_settings (
  org_id                  text primary key,
  currency                text not null check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint not null check (fiscal_year_start_month between 1 and 12),
  sales_threshold         numeric(12, 2) not null check (sales_threshold >= 0),
  updated_at              timestamptz not null default now(),
  updated_by              text not null
);

-- The same row-level security as every business table (0006).
alter table company_settings enable row level security;
alter table company_settings force row level security;
create policy tenant_isolation on company_settings
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- update_company_settings creates the row the first time and changes it
-- after. No DELETE: a company's settings are never removed by a tool.
grant select, insert, update on company_settings to stockroom_app;

revoke truncate on company_settings from current_user;
