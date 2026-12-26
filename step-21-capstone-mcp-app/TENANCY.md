# Tenancy decision record (step 7)

> **Step 21 note.** This decision record was copied from step 7 and kept up to step 20. Stockroom Inventory chose differently: every company is on the shared tier, with row-level security, and the enterprise tier was left out (see NOTES.md, Extras left out). The tenant router stays so a dedicated database can be added later without changing a tool. Instruction 7 updates this record.

Stockroom is signing many small distributors on a shared plan and one large
retailer that insists on its own database and its own sign-in. One deployment
must serve them all, and a single leak between them would end Stockroom's
business. This file records how the server keeps companies (tenants) apart,
why, and how every part of the server gets the company it works for.

Sources read for this decision:

- Neon, [Multitenancy with Neon](https://neon.com/docs/guides/multitenancy)
- Book 19.7, [Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/)
- Book 18.9, 18.10, 18.12 and 18.14 (what a tenant is, where it comes from,
  what else carries it, a company's life), and 19.9, 19.10 and 19.11 (one
  company per transaction, where the guarantee stops, per-company rules)
- The F7 (data) and F9 (sign-in) multi-tenant checklists in the book's field guides

## 1. The three isolation models

| Model | What it means here |
|---|---|
| **Shared schema with RLS** (pool) | Every company's rows sit in the same tables. Each row carries `org_id`, and row-level security shows a transaction only the rows of the company set with `set_config('app.tenant_id', $1, true)`. This is what steps 5 and 6 built. |
| **Schema per tenant** (bridge) | One database, one Postgres schema per company (`org_abc.orders`, `org_xyz.orders`), chosen per request with `search_path`. |
| **Database per tenant** (silo) | Each company gets its own database. On Neon that is best done as its own **Neon project**: its own compute, region and point-in-time restore. A second database inside the same Neon branch would share that branch's compute and restore history, so it isolates the data but not the load or the backups. |

## 2. Comparison

| | Shared schema with RLS | Schema per tenant | Database (Neon project) per tenant |
|---|---|---|---|
| **Isolation** | Logical. The database enforces it (RLS forced, a connector role without `BYPASSRLS`), and every query also filters by `org_id`. A forgotten `WHERE` still returns nothing (fails closed, book 19.9). The weak point is the one place that sets the company. | Logical. A forgotten filter is not the risk, but a wrong `search_path` reads another company's schema in full (book 19.7). Pooled connections make a leftover `search_path` a real leak path. | Physical. A different host, password and Hyperdrive config. A bug in one company's query cannot reach another company's rows at all. The weak point is the router that picks the database. |
| **Cost** | A new company costs "a few rows" (19.7). One compute for everyone. Free for us. | A set of tables per company in one database. Same compute. Neon notes it "doesn't reduce operational complexity or costs". | "A database, often with its own compute" (19.7). Neon scales idle projects to zero, so "inactive projects remain practically free", but each active one is billed, and plans cap projects (Launch 100, Scale 1,000; check the Free plan on [Neon plans](https://neon.com/docs/introduction/plans)). Plus one Hyperdrive config per database. |
| **Migrations** | One run, once (19.7). | One run per schema, so N runs inside one database, and the catalog grows with every company. | One run per database. Needs a script that applies every pending migration to every tenant database and stops on drift (Neon's guide loops over projects for the same reason). |
| **Noisy neighbours** | One company's heavy query slows the others (19.7). Handled with per-company limits (book 18.12 rule 5) and, if needed, by moving the company out. | Same shared compute as the pool, plus catalog strain with many schemas. | None between tenants: "a spike in usage for one tenant doesn't affect others" (Neon). Many databases hit connection limits and a bill per database (19.7). |
| **Backups and restore** | One backup for all. Restoring one company means restoring a copy and moving that company's rows back by `org_id`. Export and delete go through the same RLS rules. | Copy or drop one schema. Neon says it "limits the potential" of instant point-in-time restore per tenant. | Per-company point-in-time restore, "without risking disruption to your entire fleet" (Neon). Export is the whole database; deletion is dropping the project. |
| **Compliance and residency** | Every company's data is in the shared project's region. Fine for most contracts. Proof of separation is the RLS tests and the data matrix. | Same region as everyone. Easier to show an auditor "your tables" but not a separate system. | "Each Neon project can be deployed in a specific region" (Neon), so a contract that needs data in one country, its own backup schedule or its own keys can be met. |

## 3. Decision

**Shared schema with row-level security is the default for every company.**
Every new company starts there (book 19.7: "Start every company in shared
tables"). This is the shared tier, and it is what steps 5 and 6 already built
and tested.

**An "enterprise" tier gets a dedicated Neon database, in its own Neon project.**
A company moves there only for a reason we can write down: a contract that
needs its own database or region (Stockroom's large retailer), its own
backup and restore schedule, or a size that slows everyone else. We use a
separate project, not a second database in the shared branch, because only a
project gives it its own compute, region and point-in-time restore, which are
the reasons it asked. It also keeps Neon's 10-branch limit for the shared
project free for the step branches (`docs/costs-and-cleanup.md`).

**Schema per tenant is not used.** It costs nearly as much work as a database
per tenant (migrations per company, a `search_path` that must be right on
every pooled connection) without giving the separate compute, region or
restore that the enterprise customer actually asks for. Neon advises against
it for SaaS too.

Rules that hold in both tiers, so the tools never need to know the tier:

1. The company comes only from the verified token's `org_id`, chosen when the
   user connects. No tool, resource or prompt takes a company or user ID as
   input, and there is no switch-company tool: to work in another company the
   user reconnects (book 18.10).
2. Membership and role are re-read from the auth database on every request,
   so a removed or demoted user loses access on their next call.
3. The dedicated database runs **the same numbered migrations** as the shared
   one, including `org_id` on every row and RLS forced on every table. With
   one company inside, RLS is a second guard rather than the main wall, but
   it keeps one code path and one set of tests for both tiers.
4. Every query still runs in one transaction with the company set by
   `set_config(..., true)` and still says `where org_id = $1`.
5. Every Hyperdrive config, shared or dedicated, has query caching off, and
   connects as `stockroom_app` (no `BYPASSRLS`, no schema changes).
6. Only the tenant router (in `src/db/`) knows which database a company uses.
   Tools call `forTenant(ctx, ...)` exactly as in step 6.

What it costs us: a migration script that runs across every tenant database,
one Hyperdrive config and one Worker binding per dedicated company (so adding
an enterprise company is a config change and a redeploy, not a database row
alone), and a second set of credentials to keep safe.

## 4. Where the server touches company data today

Everything below was read from the step 6 code copied into this step.

| # | Place | What company data it touches | How it gets the company today | Gap |
|---|---|---|---|---|
| 1 | `src/index.ts` + `src/auth/caller.ts` (`resolveCaller`) | Token claims, `member` row in D1 | `org_id` claim from the verified token; membership and role read from D1 on every request; result put in `authInfo.extra.caller` | No `tier`, no `requestId` yet |
| 2 | `src/auth/create-auth.ts` (company picker `/select-company`, `customAccessTokenClaims`) | The user's memberships in D1 | Signed-in session; the picked company is re-checked against the user's memberships before it is sealed into the token as `org_id` | None |
| 3 | `describe_schema` | Row counts per table | `callerOf(ctx).orgId` + `forTenant` (RLS) + `where org_id = $1` | Always the shared database |
| 4 | `answer_business_question` | Sales answers | Same as 3 | Same as 3 |
| 5 | `compare_designs` | Normalized tables (company) and `staging.flat_sales` (shared sample, no `org_id`) | Same as 3 for the company side | The sample is not company data and must never hold any; it is created by migrations in every database, dedicated ones included |
| 6 | `list_orders` | Orders | Same as 3 | The `cursor` carries only the filters and position, not the company and user (book 18.12 rule 4). RLS still stops a leak, but a cursor from one company or user should be refused by name. **Fixed in prompt 7: cursors are signed and bound to company and user (section 9)** |
| 7 | `get_sales_summary` | Totals by month, product, customer | Same as 3 | Same as 3 |
| 8 | `create_order` | Writes orders and items | Same as 3, plus a per-company advisory lock for the next order number | Same as 3 |
| 9 | `list_company_members` (admin) | Members, names, emails in D1 | `callerOf(ctx)` for company and role; `where organizationId = orgId` through Better Auth's adapter | None |
| 10 | Error replies (`toolError`, `OrderRefused`) | IDs the user typed | "was not found in your company" reads the same for another company's row and a row that doesn't exist (book 19.10) | Needs a test that proves it in both tiers |
| 11 | Logs: `tool_storage_error` (`src/tools/errors.ts`, `list_company_members`), `db_connection_error`, `db_close_error` (`src/db/client.ts`) | Error codes and names only, never rows (`errorForLog`) | None: the lines carry no company, user or request | No per-call log line with company, user, tool, outcome and duration (book 18.12 rule 6) |
| 12 | Resources | None registered (the step 3 notes resources were removed in step 5) | n/a | Any new one must read the company from the context, never from the URI |
| 13 | Prompts | None registered | n/a | Same as 12 |
| 14 | Workers KV | No KV binding in this step yet | n/a | Company settings (prompt 5) will need company-scoped keys |
| 15 | `npm run db:migrate` (`scripts/migrate.ts`) | Schema of the shared database | Owner connection string from `.env.migrate`, one database | Must run across every tenant database |
| 16 | `npm run db:seed -- <orgId>` (`scripts/seed-my-company.ts`, `db/seed.ts`) | Writes one company's demo rows | Operator passes the company ID on the command line (not a tool) | Must write to the company's own database when it is dedicated |
| 17 | `withTenant(orgId, ...)` in `src/db/tenant.ts` | Any | A company ID passed in by the caller | Test-only today; must stay out of tool code |

## 5. Plan: how each place gets the tenant context

**One tenant context per request.** `src/index.ts` keeps verifying the token
with `requireMcpAuth`. A new tenant module (`src/tenant/`) replaces
`resolveCaller` with `resolveTenant(claims)`, which returns
`{ orgId, userId, role, tier, requestId }` or nothing:

- `orgId` and `userId` from the verified token (`org_id`, `sub`), never from
  input;
- `role` from the D1 `member` row, read on every request (removed: 403;
  demoted: admin tools refuse on the next call);
- `tier` and the database binding from the `tenants` table (see 6);
- `requestId` made fresh per request, for logs and, later, the tenant envelope.

It rides in `authInfo.extra.tenant`, and handlers read it with
`tenantOf(ctx)` (today's `callerOf`). A token without `org_id` stays a 401.

| Place (from section 4) | Plan |
|---|---|
| 1 Token check | `resolveTenant` as above, built once, read-only for the rest of the request |
| 2 Company picker | No change. `list_my_companies` (prompt 5) reads the same memberships and tells the user to reconnect to switch |
| 3 to 8 Sales tools | No change in the tools: they keep calling `forTenant(ctx, fn)`. Inside it, the **tenant router** picks the database from `tenantOf(ctx).tier` (shared: `env.HYPERDRIVE`; enterprise: the company's own Hyperdrive binding), then opens the transaction and sets `app.tenant_id` as today. An architecture test checks that no file under `src/tools/` or `src/sales/` reads the tier or a Hyperdrive binding |
| 5 `compare_designs` sample | Stays a shared read-only sample created by the migrations in every database; noted in the migration so no real company data is ever put in `staging` |
| 6 `list_orders` cursor | The cursor also records `orgId` and `userId`; a cursor made for another company or user is refused with the same "not one this tool made" reply |
| 9 Members tools | Read the company and role from the tenant context; `invite_member` and `remove_member` (prompt 5) do the same and check the admin role themselves |
| 10 Error replies | Keep one wording for "not yours" and "doesn't exist"; the cross-tenant suite checks it in both tiers |
| 11 Logs | One JSON line per tool call: `requestId`, `orgId`, `userId`, `tool`, `outcome`, `durationMs`. Never the token, the inputs, the results or SQL. The existing error lines gain `requestId` and `orgId` |
| 12, 13 Resources and prompts | Any future one reads `tenantOf(ctx)`; URIs never contain a company ID; caller-dependent list or read results use `cacheScope: "private"` |
| 14 KV | Keys only through `tenantKey(ctx, ...parts)`, which returns `org:<orgId>:...`. Settings at `tenantKey(ctx, "settings")`, cleared on update |
| 15 Migrations | `db:migrate` gains an "all tenants" mode: the shared database first, then each dedicated database listed in the tenants table, stopping on the first failure and reporting which databases are behind |
| 16 Seed | Looks up the company's tier and seeds its own database |
| 17 `withTenant` | Stays for tests; the architecture test keeps it out of `src/tools/` and `src/sales/` |
| Later steps | `tenantObjectName(ctx)` for Durable Objects (`org:<orgId>:user:<userId>`), and a `TenantEnvelope` (`orgId`, `userId`, `requestId`) for queue messages, Workflow params, tasks and events, re-checked before any write |

## 6. Open points for the build (prompts 3 and 4)

- **Where the `tenants` table lives.** The router must read the tier before
  it knows which database to open, so the table cannot live in a dedicated
  database. Proposal: in the shared Neon database, under the same RLS policy
  (a company can read only its own row), read on every request with no
  cache, because a stale tier could send a write to the wrong database. A
  company with no row is shared-tier, since every company starts there.
  D1 is the other option, but D1 is kept for auth data only.
- **Adding a dedicated company needs a redeploy**, because a Hyperdrive
  binding is declared in `cloudflare.config.ts`. The `tenants` row stores only the
  binding's name, and the router accepts only names in a fixed list in code,
  so a bad row cannot point a company at an arbitrary binding.
- **Moving a company between tiers** is a script, not a tool: copy its rows,
  check the data matrix, then flip the `tenants` row. Not built in this step.
- **The cross-tenant suite** (prompt 7) needs a dedicated database in the
  tests too: a temporary branch of the dedicated project, made and deleted
  per run like the shared one.

## 7. Company settings, members and invitations (prompt 5)

### Settings

- `get_company_settings` (any member) and `update_company_settings` (admins
  only): currency, fiscal year start month, large-sale threshold.
- The truth is Neon's `company_settings` table (migration 0009): one row per
  company, row-level security forced, in the company's own database, so an
  enterprise company's settings never sit in the shared database.
- There is no shared default. A company that never saved settings has no
  row, and the tool says "no settings yet" rather than inventing values
  (book 19.11). The first save needs all three fields.
- Workers KV (`CONFIG_CACHE`) keeps a copy under `tenantKey(ctx, "settings")`,
  that is `org:<orgId>:settings`, for 60 seconds. The cached value also
  carries its `orgId`, and a value for another company is ignored, so even a
  misfiled entry can't be shown to the wrong company (a mutation test that
  dropped the company from the key was stopped by this second check).
- An update deletes the cached copy after its transaction commits. Two gaps
  remain, both bounded by the 60-second lifetime: a read that fetched the
  old row just before the commit can put it back in the cache, and KV can
  take up to about a minute to show the delete in other locations.
- If KV fails, reads fall back to Neon; the tool never fails because of
  the cache.

### Members

- `list_my_companies` lists the user's own memberships and marks the one
  this connection is for. It switches nothing: the user reconnects and picks
  another company on `/select-company`.
- `invite_member` and `remove_member` are admin-only. Better Auth's own
  organization endpoints want a signed-in browser session, not the
  connector's OAuth token, so these tools write through Better Auth's
  database adapter, for the company in the tenant context only, and check
  the caller's role themselves (read from the member table on this request).
- People are named by email, never by user id, and `remove_member` gives the
  same answer for an unknown email and for someone outside the company, so
  it can't be used to find out who has an account.
- `remove_member` deletes the membership, so the person's next `/mcp` call
  for this company gets 403 even though their access token has not expired.
  It also deletes their refresh tokens, access tokens and consent for this
  company only, so their client can't quietly get a new token for it (book
  18.14). Their account and their other companies are untouched.
- An admin can't remove themselves, so a company always keeps the admin who
  is acting.

### Invitations without email (the limit)

The server sends no email. So:

1. `invite_member` stores a pending invitation (48 hours) and returns a link,
   `/accept-invitation?id=...`. The admin sends it to the person themselves.
2. On that page the person signs in, and Better Auth accepts **only for a
   signed-in user whose email is the invited one and is verified**
   (`requireEmailVerificationOnInvitation: true` in
   `src/auth/create-auth.ts`, on top of Better Auth's own email match). A
   forwarded or leaked link is useless to anyone else.
3. Who has a verified email:
   - accounts created through a company's identity provider (SSO, section
     8): the IdP vouches for the address (`trustEmailVerified`), and only for
     addresses on the company's verified domain. These people can accept.
   - email-and-password accounts: never, because verifying one needs an
     email to be sent. They can't accept an invitation.

For a password account, an operator can mark the email verified by hand in
the auth database, for example for a test account:

```
npx wrangler d1 execute learn-mcp-step-16-auth --remote --command "update \"user\" set emailVerified = 1 where email = 'person@example.com'"
```

That is a deliberate operator action for testing, not a product path. The
real fix, for later, is an email service, so Better Auth can send
verification emails.

Also not built: listing or cancelling pending invitations, changing a
member's role by tool, and a guard against two admins removing each other
at the same moment (which could leave a company with no admin).

## 8. Company sign-in (SSO), linked to the company (prompt 6)

A company links its own OIDC identity provider (Okta, Entra ID, Google
Workspace...) to its organization, and its staff who sign in through it land
in that company as `member`.

### How a company sets it up

1. Stockroom approves the IdP's origin (`SSO_IDP_ORIGINS` in
   `cloudflare.config.ts`, an operator decision, then deploy).
2. The company's admin, signed in, calls `POST /api/auth/sso/register` with
   `organizationId` (their company; the server refuses a provider linked to
   no company, and a non-admin gets 403), `domain` (their email domain) and
   the IdP's endpoints.
3. The admin publishes the DNS TXT record and calls
   `/api/auth/sso/verify-domain`. Until then nobody can sign in through it.

### What happens when someone signs in through it

On `/sign-in` they type their work email under "Sign in with your company".
Better Auth finds the provider by the email's domain, sends them to the IdP,
checks the ID token it returns (issuer, audience, signature against the
IdP's JWKS), then:

1. **The email must be on the company's verified domain**
   (`assertSsoEmailInDomain` in `src/auth/create-auth.ts`). An IdP that
   vouches for `someone@gmail.com` is refused with
   `SSO_EMAIL_OUTSIDE_COMPANY_DOMAIN` and no account is made.
2. **The account:** a new person gets an account with no personal company;
   someone who signed in before through this IdP gets the same account. An
   existing password account with the same email is linked only if its own
   email is verified; otherwise Better Auth refuses ("account not linked"),
   so an IdP can't take over an account someone else created.
3. **The company:** the SSO plugin adds them to the provider's company as
   `member` (`organizationProvisioning.defaultRole`; no IdP group ever maps
   to admin). The new session's company is set to that company.
4. **The connection:** someone in one company goes straight to consent, and
   the access token's `org_id` is that company. From here it is the same as
   any other connection: the tenant module re-reads membership and role on
   every call, and the tenant router sends the company to its shared or
   dedicated database. The IdP's own tokens never reach `/mcp`.

### How this differs from step 4

| | Step 4 | Step 7 |
|---|---|---|
| Provider linked to a company | Yes, `organizationId` required | Same |
| Which company the connection speaks for | `org_id` in the token; membership and role re-read on every call (`resolveCaller`); one database for everyone | Same, resolved once into the tenant context with the company's tier and database, so an SSO company on the enterprise tier lands in its own database |
| Company chosen after SSO | The session's first company, whichever that was | The company whose IdP was used, ticked on the picker |
| Email the IdP vouches for | Ignored (never verified) | Trusted (`trustEmailVerified`), but only on the company's verified domain |
| Accepting an invitation to another company | Not possible (invitations came in step 7) | Possible for SSO staff, because their email is verified |
| Tested | Up to the redirect to the IdP; "not tested end to end (needs a real IdP)" | End to end against a test IdP (`test/mock-idp.ts`): ID token, account, membership, consent, token, `/mcp` |
| Removing someone | Removed from the member table | Same, plus their tokens for that company, and the admin is warned that the IdP can add them back (below) |

### Someone in two companies

A person can belong to the company whose IdP they use and to others: an
existing account they linked (once its email was verified), or another
company that invited them (their SSO email is verified, so they can accept).

- **Every sign-in through Acme's IdP asks which company**, because they have
  more than one, with **Acme ticked**. Continue, and the connection is for
  Acme.
- **They may pick the other company instead.** The IdP proved who they are,
  and they are a member there too, so it isn't a security boundary; it is
  their choice, made on Stockroom's page, never by a tool.
- **Each connection still speaks for exactly one company** for its whole
  life (`org_id` in the token, consent stored per company). Changing company
  means connecting again.
- **Roles are per company.** Sara can be a member at Acme and an admin
  somewhere else; the role comes from that company's member row on every
  call.
- **Not built: "SSO only" for a company.** Today an Acme member who also has
  a password could reach Acme without the IdP. A company that requires its
  IdP would need a rule that its connections come only from SSO sign-ins.

### The IdP decides who comes back

`remove_member` ends a person's access at once (their next call gets 403,
and their tokens for that company are deleted). But the SSO plugin adds
anyone the IdP signs in back as `member`, so the next sign-in through the
IdP undoes the removal. A tested fact, not a bug: for an SSO company the IdP
is the list of staff. So `remove_member` says so
(`rejoins_through_sso: true`) and tells the admin to remove the person in the
IdP too. The full fix is SCIM provisioning, or a block list, for later.

### Still not tested live

No real IdP is approved (`SSO_IDP_ORIGINS` is empty in `cloudflare.config.ts`), so
none of this has run against Okta or Entra ID, and domain verification has
not been run against real DNS.

## 9. Cross-tenant test results

The suite is `test/tenancy/` (inside `test/`, so `npm test` runs it with
everything else). Last run: 2026-12-07, **71 of 71 attempts refused**, full
suite 279 of 279 passing, typecheck clean.

### The two companies

`test/tenancy/fixtures.ts` builds them fresh for each file, on the run's own
Neon test branches:

| | Company A | Company B |
|---|---|---|
| Tier | Shared: shared tables, row-level security | Enterprise: its own database (`HYPERDRIVE_ENTERPRISE_1`) |
| People | Admin Ana, member Amir | Admin Bilal, member Bea |
| Data | The sample (130 orders) plus `A-Only` rows | The sample plus `B-Only` rows |
| Settings | PKR, cached in KV | EUR, cached in KV |

Both have the same sample, so a guessed id like customer 3 exists in both.
The `X-Only` rows have ids far above the sample's, so a guessed id is one
the other company really has and the caller hasn't. A leak would show as a
"trace": the other company's `X-Only` names, order number, company id,
user ids, emails or admin's name, all searched for in every reply.

Most attempts run both ways: A (shared) against B (dedicated), and B
against A.

### Results

| # | What the attacker tried | File | Tests | Result |
|---|---|---|---|---|
| 1 | **Every tool**, as the attacker's admin, with arguments naming the victim (`org_id`, `orgId`, `organizationId`, `company_id`, `tenant`, `tenant_id`, `user_id`) | `tools.test.ts` | 24 (12 tools, both ways) | Refused or ignored, no trace. The names are dropped by the schemas |
| 2 | A test that the attempts cover every tool `tools/list` shows | `tools.test.ts` | 1 | Passes; a new tool fails it until it has attempts |
| 3 | **Guessed order ids**: `list_orders` by the victim's own customer and product ids; every page of the caller's own list | `tools.test.ts` | in 1 | No order of the victim's, even its newest |
| 4 | The victim's own **`list_orders` cursor** | `tools.test.ts` | in 1 | Refused: "not one this tool made for you" |
| 5 | `create_order` with the victim's customer, product, or both | `tools.test.ts` | in 1 | Refused; the victim's order count unchanged |
| 6 | `update_company_settings`, `remove_member` of the victim's people, `invite_member` of the victim's member | `tools.test.ts` | in 1 | Only the caller's company changes; removing the victim's people gives the same reply as an unknown email, and they keep working |
| 7 | **Resource and note URIs** guessed from B's ids (`note://`, `notes://org:<B>:user:...`, `stockroom://orgs/<B>/orders/<id>`, `kv://org:<B>:settings`, `ui://`, `file://`) | `resources-prompts.test.ts` | 1 | Every read an error, no trace |
| 8 | `resources/list`, templates, `prompts/list`, `prompts/get` with B's ids | `resources-prompts.test.ts` | 3 | Nothing listed; every get an error |
| 9 | **KV keys**: every KV call during every tool A can call | `kv.test.ts` | 1 | Every key under `org:<A>:` |
| 10 | B's cached settings, and B's copy planted under A's key | `kv.test.ts` | 2 | A always gets its own settings |
| 11 | `tenantKey` parts that climb into B's prefix (`x:org:<B>:settings`) | `kv.test.ts` | 1 | Refused |
| 12 | Every key in the namespace | `kv.test.ts` | 1 | All `org:<orgId>:settings` |
| 13 | **No WHERE clause**: `select *` from every business table, attacker's tenant set, **in the victim's database** | `database.test.ts` | 12 (6 tables, both ways) | No row of the victim's; RLS alone holds |
| 14 | **Every read tool with its WHERE clauses removed** (the SQL rewritten at the driver), the attacker misrouted into the victim's database | `database.test.ts` | 2 | No trace; two mistakes at once and nothing leaks |
| 15 | The Worker's role turning RLS off: `row_security = off`, `set role neondb_owner`, drop the policy, disable RLS | `database.test.ts` | 4 | All refused by Postgres |
| 16 | No tenant set at all, both databases | `database.test.ts` | 1 | Zero rows |
| 17 | **Switching** by picking B while connecting | `switching.test.ts` | 1 | Better Auth refuses; the token is for A |
| 18 | A session row tampered to say B | `switching.test.ts` | 1 | Sent back to the picker, never a token for B |
| 19 | An access token edited to say B (signature kept; `alg: none`) | `switching.test.ts` | 2 | 401 |
| 20 | A switch tool, or Better Auth's set-active called with a bearer token | `switching.test.ts` | 2 | No such tool; refused |
| 21 | **After removal** (both tiers): `tools/list`, every tool, resources, prompts with the token still held | `removal.test.ts` | 6 | 403 on the next call |
| 22 | After removal: refresh token, and connecting again | `removal.test.ts` | 4 | Refused |
| 23 | After removal: their own company, and the company's other people | `removal.test.ts` | 2 | Still work |

### What the suite found and changed

- **`list_orders` cursors are now signed and bound to company and user**
  (`src/sales/orders.ts`). Before, a cursor was plain base64 JSON that
  worked for anyone. It could not leak data (the company comes from the
  token, and RLS holds), but it was the gap noted in section 4 (book 18.12,
  rule 4), and attempt 4 refuses it. The signature is HMAC-SHA256 with a key
  derived from `BETTER_AUTH_SECRET`, over the company, the user and the
  cursor; any other company's, user's or edited cursor is refused with the
  same reply as a made-up one.
- Nothing else leaked.

### Proof that the tests bite

Each change below was made by hand, the suite run, and the change undone.

| Mutation | Caught by |
|---|---|
| Cursor signature not checked | `list_orders`, both ways |
| Settings KV key without the company | 3 KV tests |
| Membership not re-read on each request | 6 removal tests |
| `remove_member` finds the member by user, not company | `remove_member` (and every later tool attempt, once B's admin was gone) |
| RLS disabled on `orders` in both databases | 4 database tests |

With RLS off on `orders` alone, the tools themselves still leaked nothing:
their SQL joins `orders` to `customers` and `order_items`, which still had
RLS. Defence in depth, but not something to rely on; the direct table scans
are what catch it.

### Limits of this proof

- The database trusts `app.tenant_id`. The Worker's role could set it to
  another company with its own SQL. What stops that is the shape of the
  code, not Postgres: only `src/db/` opens a connection, and every tool that
  touches Neon goes through `forTenant`, which sets the company from the
  tenant context (both checked by `test/architecture.test.ts`).
- There are no resources or prompts in this step, so attempts 7 and 8 prove
  an empty surface. The first resource or prompt added makes the listing
  tests fail until it has its own attempts.
- KV entries can be up to about a minute stale across locations (section 7);
  the suite runs in one location.
- The suite runs against test branches, not the live Workers deployment.
