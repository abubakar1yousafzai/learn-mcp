-- 0019: plans and payments (step 20).
--
-- Stockroom sells three plans (Free, Team, Business). Payment happens on
-- Stripe's own Checkout page, never in the chat, and Stripe tells this server
-- what happened through a signed webhook (src/billing/webhook.ts).
--
-- Like the tenants table (0007), billing is read in the SHARED database only,
-- for every company, enterprise ones included: a plan is about the customer,
-- not about where its sales data lives, and the webhook needs one place to
-- look. This file also runs on every dedicated database (one set of
-- migrations everywhere), where the tables stay empty and unused.
--
--   plans               the catalogue: three rows, the same for everyone
--   company_plans       each company's plan and its Stripe subscription
--   checkout_sessions   every Checkout session the server made, and for
--                       which company: the webhook finds the company HERE,
--                       never in Stripe's metadata or anything a client sent
--   stripe_events       every Stripe event applied, so each runs once

-- The catalogue. Not company data (no org_id), so no row-level security: the
-- connector may read it and nothing else.
--   monthly_credits     the monthly limit, counted per company (step 20,
--                       prompt 4); each tool costs a few credits
--   stripe_lookup_key   the lookup key of the plan's Stripe price. The price
--                       ids differ per Stripe account, so the server finds the
--                       price by this key (scripts/stripe-setup.ts creates
--                       prices with these keys). NULL for Free: nothing to pay.
create table plans (
  code              text primary key check (code in ('free', 'team', 'business')),
  name              text not null,
  price_cents       integer not null check (price_cents >= 0),
  monthly_credits   integer not null check (monthly_credits > 0),
  stripe_lookup_key text unique,
  constraint plans_paid_has_price check ((price_cents = 0) = (stripe_lookup_key is null))
);

insert into plans (code, name, price_cents, monthly_credits, stripe_lookup_key) values
  ('free',     'Free',     0,    500,   null),
  ('team',     'Team',     2900, 10000, 'stockroom_team_monthly'),
  ('business', 'Business', 9900, 50000, 'stockroom_business_monthly');

grant select on plans to stockroom_app;
revoke truncate on plans from current_user;

-- Each company's plan. A company with no row is on Free, so a new company
-- needs no row until it pays.
--   status            Stripe's subscription status. Only active and trialing
--                     give the paid plan's limits; anything else counts as
--                     Free (src/billing/plans.ts)
--   last_event_at     the creation time of the newest Stripe event applied.
--                     Stripe doesn't promise order, so an older event that
--                     arrives late is ignored instead of undoing a newer one
create table company_plans (
  org_id                 text primary key,
  plan_code              text not null default 'free' references plans (code),
  status                 text not null default 'active'
                         check (status in ('active', 'trialing', 'past_due', 'unpaid', 'canceled',
                                           'incomplete', 'incomplete_expired', 'paused')),
  stripe_customer_id     text unique check (stripe_customer_id ~ '^cus_'),
  stripe_subscription_id text unique check (stripe_subscription_id ~ '^sub_'),
  current_period_end     timestamptz,
  last_event_at          timestamptz,
  updated_at             timestamptz not null default now()
);

-- A Checkout session the server created for a company. Written by the
-- upgrade_plan tool for the signed-in company, by an owner or admin only.
create table checkout_sessions (
  session_id   text primary key check (session_id ~ '^cs_'),
  org_id       text not null,
  plan_code    text not null references plans (code) check (plan_code <> 'free'),
  created_by   text not null,
  created_at   timestamptz not null default now(),
  completed_at timestamptz
);
create index checkout_sessions_org on checkout_sessions (org_id, created_at desc);

-- Every Stripe event this server has acted on. The primary key makes a second
-- delivery of the same event a no-op, even two at the same moment.
--   outcome   applied, or why it changed nothing (ignored_old, ...)
create table stripe_events (
  event_id       text primary key check (event_id ~ '^evt_'),
  org_id         text not null,
  type           text not null,
  stripe_created timestamptz not null,
  outcome        text not null,
  processed_at   timestamptz not null default now()
);

-- The same row-level security as every company table (0006): a transaction
-- sees and writes only the rows of the company it set.
alter table company_plans enable row level security;
alter table company_plans force row level security;
create policy tenant_isolation on company_plans
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table checkout_sessions enable row level security;
alter table checkout_sessions force row level security;
create policy tenant_isolation on checkout_sessions
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table stripe_events enable row level security;
alter table stripe_events force row level security;
create policy tenant_isolation on stripe_events
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- No deletes: a plan, a session and an event are kept as the record.
grant select, insert, update on company_plans, checkout_sessions to stockroom_app;
grant select, insert, update on stripe_events to stockroom_app;

revoke truncate on company_plans, checkout_sessions, stripe_events from current_user;

-- The webhook's one question, asked with no company set (Stripe's request has
-- no signed-in user): which company is this Checkout session for?
--
-- Row-level security hides every session from a connection with no company,
-- so, like pending_event_orgs() in 0017, this is a SECURITY DEFINER function,
-- granted on purpose and kept narrow:
--   - it returns one company id, or NULL, never a row, a plan or a list;
--   - it answers only for an exact session id, and Stripe's ids (cs_...) are
--     long and random, so it can't be used to walk the table;
--   - search_path is fixed, so a table of the same name elsewhere can't be
--     swapped in.
-- The webhook then sets that company as the tenant (withTenant, the step 6
-- helper) before it reads or changes anything.
-- test/data-matrix.test.ts allows this function and pending_event_orgs(), and
-- nothing else.
create function company_for_checkout_session(session text) returns text
  language sql
  stable
  security definer
  set search_path = public, pg_temp
as $$
  select org_id from checkout_sessions where session_id = session
$$;

revoke execute on function company_for_checkout_session(text) from public;
grant execute on function company_for_checkout_session(text) to stockroom_app;
