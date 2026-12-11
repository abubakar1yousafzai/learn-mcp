-- 0015: sales reports (step 13, Cloudflare Workflows).
--
-- One row per report. The generate_sales_report Workflow
-- (src/reports/workflow.ts) builds a report in named steps: it checks the
-- user who started it, reads a year of orders in pages, computes the totals
-- and saves them here. The row is also how anyone follows the run: a
-- Workflow's own status says "running" or "complete", but never which step
-- it is on, so each step writes current_step itself.
--
-- The report belongs to the user who started it (user_id) in their company
-- (org_id). Status checks show a user only their own reports.
--
-- Status:
--   running            the Workflow is reading or computing
--   awaiting_approval  saved; waiting for a company admin to approve it
--   published          approved and published
--   refused            stopped because someone lost the right to go on
--                      (the starter left the company, or the approver is no
--                      longer an admin); reason says which
--   expired            nobody approved it in time
--   failed             stopped for a reason retrying can't fix; reason says why
--
-- Every write the Workflow makes is guarded by the status it expects to
-- find, so a step that runs twice (a retry, or a replay after a restart)
-- changes nothing the second time.

create table sales_reports (
  org_id       text        not null check (org_id <> ''),
  report_id    uuid        not null,
  user_id      text        not null check (user_id <> ''),
  -- The months covered: period_start is the first day of the first month,
  -- period_end the first day of the month after the last one (exclusive).
  period_start date        not null check (extract(day from period_start) = 1),
  period_end   date        not null check (extract(day from period_end) = 1),
  status       text        not null default 'running'
                 check (status in ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The step the Workflow is on, for status checks (e.g. "read-orders-page-2").
  current_step text        check (current_step is null or char_length(current_step) between 1 and 100),
  -- Why a report was refused, expired or failed, in words for the user.
  reason       text        check (reason is null or char_length(reason) between 1 and 500),
  -- The totals by month, product and customer, and a short summary of them.
  -- Small on purpose: a year has 12 months, and the lists are capped
  -- (src/schemas/reports.ts).
  totals       jsonb,
  summary      text        check (summary is null or char_length(summary) between 1 and 1000),
  -- Who approved it (prompt 5), and when it was published.
  approved_by  text        check (approved_by is null or approved_by <> ''),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  published_at timestamptz,
  primary key (org_id, report_id),
  check (period_end > period_start),
  -- A saved report has its totals; a running one doesn't yet.
  check (status = 'running' or status in ('refused', 'failed') or (totals is not null and summary is not null))
);

-- Status checks list a user's latest reports.
create index sales_reports_user_created_idx on sales_reports (org_id, user_id, created_at desc);

-- The same row-level security as every business table (0006).
alter table sales_reports enable row level security;
alter table sales_reports force row level security;
create policy tenant_isolation on sales_reports
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The Workflow inserts a report and updates it as it goes. No DELETE: a
-- report's record stays, like the orders it was built from.
grant select, insert, update on sales_reports to stockroom_app;

revoke truncate on sales_reports from current_user;
