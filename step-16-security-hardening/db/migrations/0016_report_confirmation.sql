-- 0016: progress, confirmation and cancellation for sales reports (step 14).
--
-- Step 14 serves a report as an MCP task, and adds three things to it:
--
--   progress      expected_lines and expected_orders: counted when the report
--                 is started, so a status check can say "page 3 of 6".
--   confirmation  a report over more than 12 months waits for the user to
--                 confirm its size before it reads anything. While it waits
--                 its status is awaiting_confirmation (the task shows
--                 input_required, with a form stating the size).
--   cancellation  cancelled: the user cancelled it (tasks/cancel), declined
--                 it, didn't answer in time, or was removed from the company
--                 while it waited. reason says which.
--
-- Status, all of them now:
--   running                the Workflow is reading or computing
--   awaiting_confirmation  waiting for the user to confirm a large report
--   awaiting_approval      saved; waiting for a company admin to approve it
--   published              approved and published
--   refused                someone lost the right to go on; reason says who
--   expired                nobody approved it in time
--   failed                 stopped for a reason retrying can't fix
--   cancelled              stopped before it was built; reason says why

-- The two checks that name statuses were made unnamed in 0015, so Postgres
-- named them itself. Find them by what they check, drop them, and add them
-- back with names, so a later migration can change them by name.
do $$
declare
  c record;
begin
  for c in
    select conname
      from pg_constraint
     where conrelid = 'sales_reports'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%status%'
  loop
    execute format('alter table sales_reports drop constraint %I', c.conname);
  end loop;
end
$$;

alter table sales_reports
  add constraint sales_reports_status_check
    check (status in ('running', 'awaiting_confirmation', 'awaiting_approval', 'published',
                      'refused', 'expired', 'failed', 'cancelled')),
  -- A saved report has its totals; one that never got that far doesn't.
  add constraint sales_reports_totals_check
    check (status in ('running', 'awaiting_confirmation', 'refused', 'failed', 'cancelled')
           or (totals is not null and summary is not null));

-- Counted by the tool when the report starts (null for reports from before
-- this migration). Order lines, for progress by page; orders, for the size
-- the confirmation form states.
alter table sales_reports
  add column expected_lines  integer check (expected_lines is null or expected_lines >= 0),
  add column expected_orders integer check (expected_orders is null or expected_orders >= 0);

-- No new grant: stockroom_app already has select, insert and update on this
-- table (0015), and these are new columns and statuses of the same rows.
