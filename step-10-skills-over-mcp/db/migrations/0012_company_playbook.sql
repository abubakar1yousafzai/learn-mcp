-- 0012: each company's sales playbook (step 10, Skills over MCP).
--
-- One row per company, in the company's own database (shared or dedicated),
-- read and written through forTenant like every business table. The server
-- renders it into the company-playbook skill (src/skills/company-playbook.ts)
-- for that company's users only. Workers KV holds a 60-second copy
-- (src/playbook/playbook.ts); this table is the truth.
--
-- Plain data, never instructions: an admin saves numbers and short lines of
-- text, and the server puts them under a fixed "Company data" heading, as
-- quoted text, inside a skill whose instructions only the server writes.
--
--   monthly_revenue_target  the company's revenue goal for one month, in
--                           dollars, like get_sales_summary's revenue
--   product_terms           up to 10 { "product": ..., "terms": ... } lines
--   sign_off_steps          1 to 8 steps someone completes before a monthly
--                           review counts as done
--   updated_by              the user id of the admin who last saved it
--
-- The tool checks each text's length and characters (single line, no
-- control characters); these checks keep the shape right even if a later
-- tool forgets.

create table company_playbook (
  org_id                 text primary key,
  monthly_revenue_target numeric(12, 2) not null check (monthly_revenue_target >= 0),
  product_terms          jsonb not null default '[]'::jsonb
                           check (jsonb_typeof(product_terms) = 'array' and jsonb_array_length(product_terms) <= 10),
  sign_off_steps         jsonb not null
                           check (jsonb_typeof(sign_off_steps) = 'array' and jsonb_array_length(sign_off_steps) between 1 and 8),
  updated_at             timestamptz not null default now(),
  updated_by             text not null
);

-- The same row-level security as every business table (0006).
alter table company_playbook enable row level security;
alter table company_playbook force row level security;
create policy tenant_isolation on company_playbook
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- update_company_playbook creates the row the first time and replaces it
-- after. No DELETE: a playbook is never removed by a tool.
grant select, insert, update on company_playbook to stockroom_app;

revoke truncate on company_playbook from current_user;
