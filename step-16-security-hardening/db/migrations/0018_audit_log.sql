-- 0018: the audit log of tool calls (step 16).
--
-- One row per tool call: who (user and OAuth client ids), which company,
-- which tool, when, how long, and how it ended. It answers "who changed what,
-- and when?" for a company and for an incident, long after Workers Logs have
-- rolled over.
--
-- What it never holds: arguments, results, names, emails, tokens or secrets.
-- A user and a client appear only as their ids; the outcome is one word from
-- a fixed list. So the log can be kept and read without exposing a
-- company's data or anyone's personal details (src/audit/audit.ts).
--
-- Append-only for the app: the connector may insert and read, never update
-- or delete, so a compromised Worker can't rewrite history. Only the owner
-- (migrations, an operator) can remove old rows.
--
-- Same row-level security as every business table (0006), in every tenant
-- database: a company only ever sees its own rows.

create table audit_log (
  org_id      text        not null check (org_id <> ''),
  id          bigint      generated always as identity,
  at          timestamptz not null default now(),
  user_id     text        not null check (char_length(user_id) between 1 and 100),
  client_id   text        not null check (char_length(client_id) <= 200),
  tool        text        not null check (tool ~ '^[a-z_]{1,64}$'),
  outcome     text        not null check (outcome in ('ok', 'error', 'refused', 'rate_limited', 'confirmation_asked')),
  duration_ms integer     not null check (duration_ms >= 0),
  request_id  text        not null check (char_length(request_id) between 1 and 100),
  primary key (org_id, id)
);

-- A company's recent calls, newest first; one user's calls.
create index audit_log_org_at_idx on audit_log (org_id, at desc);
create index audit_log_org_user_at_idx on audit_log (org_id, user_id, at desc);

alter table audit_log enable row level security;
alter table audit_log force row level security;
create policy tenant_isolation on audit_log
  for all to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert on audit_log to stockroom_app;
revoke truncate on audit_log from current_user;
