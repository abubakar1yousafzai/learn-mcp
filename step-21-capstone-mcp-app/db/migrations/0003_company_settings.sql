-- 0003: each company's own settings for Stockroom Inventory.
--
-- One row per company, read and written through forTenant like every business
-- table. There is no cache (the KV extra was left out): the row is small and
-- read through Hyperdrive.
--
-- No shared default row: a company that has never saved its settings has no
-- row, and get_company_settings says so plainly instead of showing another
-- company's or a made-up value.
--
--   currency                ISO 4217 code, e.g. USD, PKR, EUR: what unit costs
--                           and stock values are shown in
--   default_lead_time_days  days a supplier usually takes to deliver, when the
--                           supplier has no lead time of its own (0 to 365)
--   po_reminder_days        how often an approved purchase order that hasn't
--                           arrived is checked and marked overdue (1 to 30)
--   updated_by              the user id of the manager who last saved it

create table company_settings (
  org_id                 text primary key check (org_id <> ''),
  currency               text not null check (currency ~ '^[A-Z]{3}$'),
  default_lead_time_days smallint not null default 7 check (default_lead_time_days between 0 and 365),
  po_reminder_days       smallint not null default 3 check (po_reminder_days between 1 and 30),
  updated_at             timestamptz not null default now(),
  updated_by             text not null check (updated_by <> '')
);

-- The same row-level security as every business table (see 0002).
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
