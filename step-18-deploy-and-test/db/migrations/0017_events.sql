-- 0017: events (step 15, the MCP Events extension).
--
-- Three things:
--
--   event_outbox       every event the server emits, written in the SAME
--                      transaction as the change that caused it (the
--                      transactional outbox pattern). The order and its event
--                      commit together or not at all, so a rolled-back order
--                      never sends one and a saved order always has one.
--                      After the commit a queue message tells the Worker's
--                      consumer to deliver it; published_at records that it
--                      was. events/poll and list_recent_events read it too.
--
--   event_subscribers  which users of a company have at least one webhook
--                      subscription to an event, by name. Only an index: the
--                      subscription itself (its URL and secret) lives in that
--                      user's UserState Durable Object, never in Neon. The
--                      consumer reads this to find whom to deliver a
--                      company-wide event to (NOTES.md, the trade-off).
--
--   company_settings.monthly_sales_target
--                      the target for sales.threshold_reached. Null means off.
--
-- Both tables carry org_id and get the same row-level security as every
-- business table (0006), in every tenant database.

create table event_outbox (
  org_id        text        not null check (org_id <> ''),
  -- The order of events. One identity for the whole database, so numbers
  -- jump between companies, but within one company they rise in the order
  -- the events committed: every event is written under the company's order
  -- lock (src/sales/create-order.ts), so two of one company's transactions
  -- never interleave. events/poll's cursor is this number.
  seq           bigint      generated always as identity,
  -- The spec's eventId, the dedupe key: order.created:<order_id>,
  -- sales.threshold_reached:<YYYY-MM> (src/schemas/events.ts). Unique per
  -- company, which is what keeps the threshold event to once a month.
  event_id      text        not null check (char_length(event_id) between 1 and 100),
  name          text        not null check (name in ('order.created', 'sales.threshold_reached')),
  -- The payload, checked against its Zod schema before it is written.
  data          jsonb       not null,
  -- The tenant envelope (step 7) of the request that caused it: the company
  -- is org_id; who and which request are kept for the audit trail.
  actor_user_id text        not null check (actor_user_id <> ''),
  request_id    text        not null check (request_id <> ''),
  created_at    timestamptz not null default now(),
  -- Set by the consumer once every subscriber has it. Null: still to deliver.
  published_at  timestamptz,
  primary key (org_id, seq),
  unique (org_id, event_id)
);

-- events/poll and list_recent_events: one company's events after a cursor.
create index event_outbox_org_name_seq_idx on event_outbox (org_id, name, seq);
-- The consumer and the sweeper: what is still to deliver.
create index event_outbox_unpublished_idx on event_outbox (org_id, seq) where published_at is null;

create table event_subscribers (
  org_id  text not null check (org_id <> ''),
  user_id text not null check (user_id <> ''),
  name    text not null check (name in ('order.created', 'sales.threshold_reached')),
  primary key (org_id, user_id, name)
);

alter table company_settings
  add column monthly_sales_target numeric(12, 2) check (monthly_sales_target is null or monthly_sales_target > 0);

-- The same row-level security as every business table (0006).
alter table event_outbox enable row level security;
alter table event_outbox force row level security;
create policy tenant_isolation on event_outbox
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table event_subscribers enable row level security;
alter table event_subscribers force row level security;
create policy tenant_isolation on event_subscribers
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The outbox: written with the order, marked published once, and emptied of
-- published events older than 30 days (the poll retention). No other UPDATE:
-- an event never changes after it is written.
grant select, insert, delete on event_outbox to stockroom_app;
grant update (published_at) on event_outbox to stockroom_app;
-- The index: a row per user and event name, added on subscribe and removed
-- when their last subscription to that name goes.
grant select, insert, delete on event_subscribers to stockroom_app;

revoke truncate on event_outbox, event_subscribers from current_user;

-- The sweeper's one question (src/db/pending-events.ts), asked every minute
-- with no company set: which companies have events still undelivered a
-- minute after they were written? (Their queue message was lost, so the
-- sweeper sends another.)
--
-- Row-level security hides every row from a connection with no company, so
-- this is a SECURITY DEFINER function: it runs with the owner's rights,
-- which bypass row-level security. That is exactly why 0006 stopped the
-- connector from calling such functions by default. This one is granted on
-- purpose, and kept harmless:
--   - it returns company ids only, never an event, a payload or a count;
--   - it takes no arguments, so a caller can't steer it;
--   - search_path is fixed, so a table of the same name elsewhere can't be
--     swapped in;
--   - at most 100 companies per call.
-- test/data-matrix.test.ts allows this function, and only this one.
create function pending_event_orgs() returns setof text
  language sql
  stable
  security definer
  set search_path = public, pg_temp
as $$
  select distinct org_id
    from event_outbox
   where published_at is null
     and created_at < now() - interval '1 minute'
   limit 100
$$;

revoke execute on function pending_event_orgs() from public;
grant execute on function pending_event_orgs() to stockroom_app;
