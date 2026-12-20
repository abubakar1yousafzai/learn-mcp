# Step 18: production setup plan

## Context

Stockroom is going live. Today step 18 is one Worker (`learn-mcp-step-18`) with one set of resources, so a test or a bad release would hit the same data customers use. The step asks for separate dev, staging and production environments in one `cloudflare.config.ts` (cf modes), each with its own secrets, D1, Neon branch, KV, queues, Durable Object and Workflow, plus a custom domain for production. The step checklist adds: "no tenant data or settings are shared between environments" and "the cross-tenant suite passes against staging before each production release".

Decisions already made (user, 2026-12-20):
- **Dev is local only** (`cf dev` on the laptop). No deployed dev Worker.
- **Staging gets fresh test users and companies**, never a copy of production sign-in data.
- **Hyperdrive limit:** the account has 10 of the Free plan's 10 configs ([Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/#configuration-limits)). The user frees 2 by deleting step 14's Hyperdrive configs once step 14 is graded.
- **Custom domain: stay on `workers.dev`** (zero cost). `fde-bootcamp-1-2.workers.dev` is Cloudflare's free subdomain, not an owned domain, and a Worker custom domain needs a zone the user owns on the account ([custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)), which costs about $10 a year. The production mode keeps an empty `domains` list with a comment showing the one line to add later (see the end).

## The three environments

| | dev (local) | staging | production |
|---|---|---|---|
| cf mode | `development` (`cf dev` default), and `test` (Vitest) | `staging` | `production` (`cf build` / `cf deploy` default) |
| Worker | none, runs in `cf dev` | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL | `http://localhost:8787` | `https://learn-mcp-step-18-staging.fde-bootcamp-1-2.workers.dev` | `https://learn-mcp-step-18.fde-bootcamp-1-2.workers.dev` (`domains: []`) |
| D1 (sign-in) | local simulation | **new** `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` (exists) |
| Neon shared | `step-18-dev` (via `.env`) | **new** branch `step-18-staging` | `step-18` |
| Neon enterprise | `step-18-dev` | **new** branch `step-18-staging` | `step-18` |
| Hyperdrive | local string in `.env` | **new** `learn-mcp-step-18-staging-db`, `-staging-db-enterprise-1` (caching off) | existing 2 |
| KV | local | **new** `learn-mcp-step-18-staging-config` | `learn-mcp-step-18-config` |
| Queues | local | **new** `learn-mcp-step-18-staging-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq` | existing 4 |
| Workflow | local | `learn-mcp-step-18-staging-sales-report` (made on deploy) | `learn-mcp-step-18-sales-report` |
| Durable Object `UserState` | local | in the staging Worker (`worker:` = staging name) | in the production Worker |
| Cron (outbox sweeper) | local | yes | yes |
| Secrets | `.dev.vars` | own `BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_KEY` | existing (set at the first deploy) |
| Who signs in | local test users | new test users, test companies, demo data | real users (today the step 17 copy) |

Why staging branches from `step-18-dev`, not production: staging must not hold customer data. Its schema is the same (all at 0018) and `db:migrate:all --staging` keeps it in step.

## Changes to make in prompt 3

1. **`cloudflare.config.ts` becomes function-form:** `defineConfig(({ mode }) => ...)`. One `ENVIRONMENTS` table (names, D1 id, KV id, Hyperdrive ids, `BETTER_AUTH_URL`, domains) keyed by `production` and `staging`, and one `workerFor(env)` builder that returns the complete config, so every binding is written once and cannot drift between modes ([cf modes](https://developers.cloudflare.com/cf/projects/#modes), [config docs](https://developers.cloudflare.com/cf/projects/cloudflare-config/)).
   - `development` and `test` modes return the production shape with local values. **Vitest runs in mode `test`**, so this case is required or the tests stop.
   - Unknown or missing mode: throw a clear error, so a typo can never deploy staging settings to production.
   - Every name that holds the Worker name (`USER_STATE.worker`, `SALES_REPORT.worker`, queue names, Workflow export `name`) comes from the table, so staging never binds production's Durable Object, queue or Workflow.
   - `compatibilityDate` stays `2026-12-17` (pinned workerd limit).
2. **Code needs no change for queues:** `src/events/consume.ts` and `src/imports/consume.ts` match queues by suffix (`-events`, `-dlq`), so the staging names work as they are.
3. **Scripts get a staging target.** `scripts/owner-url.ts`: replace `isProd(args)` with `targetOf(args)` returning `dev | staging | prod` (`--staging`, `--prod`), and `db/databases.ts` `ownerEnv` gets a `staging` key (`OWNER_URL_STAGING`, `OWNER_URL_ENTERPRISE_1_STAGING`). Callers to update: `scripts/migrate.ts`, `seed-my-company.ts`, `set-tenant.ts`, `embed.ts`. `.env.example` gets the two new placeholder names.
4. **npm scripts:** `dev` (unchanged), `deploy:staging` = `cf deploy --mode staging`, `deploy:production` = `cf deploy --mode production`, `build:staging` / `build:production` = `cf build --mode ...`. CI later deploys with `cf deploy --prebuilt --mode <same mode>` (a prebuilt deploy with a different mode fails, by design).
5. **Secrets, never committed:** `.dev.vars` stays local. Staging's first deploy uses `npx cf deploy --mode staging --secrets-file .env.deploy.staging` (git-ignored by `.env.*`), filled by the user with two new random values. Later changes: the user runs `npx cf workers secrets update <NAME>` for the staging Worker in their own terminal. `.dev.vars.example` lists names only.
6. **Docs:** a short "Environments" section in `OBSERVABILITY.md` (which Worker, queue and Neon branch per environment). `ARCHITECTURE.md` is unchanged (no boundary changes).

## Manual work (the user, in this order)

1. Neon console: free one branch slot in each project (delete a graded step's branch, e.g. `step-14` or `step-14-dev`), then make `step-18-staging` from `step-18-dev` in the shared and the enterprise project.
2. Cloudflare dashboard: delete `learn-mcp-step-14-db` and `learn-mcp-step-14-db-enterprise-1` (only after step 14 is graded).
3. Fill the staging lines in `.env.migrate` and create `.env.deploy.staging` with 2 new secrets.
4. Run the 2 staging `hyperdrive create` commands I write (or let me run them via Node, showing only id and name). In `host`, only the hostname.
5. Sign up the staging test users (one admin and one member in company A, one admin in company B) in the browser on the staging URL.

Claude creates (each command approved): staging D1 + migrations, KV, 4 queues, then `db:migrate:all --staging`, `db:tenant` and `db:seed` for the test companies, `embed --staging` for their policies.

## Limits after this plan (second Cloudflare account, Free)

| Item | After | Limit | Source |
|---|---|---|---|
| D1 databases | 6 | 10 | Verified (`cf d1 list` shows 5) |
| Hyperdrive configs | 10 | 10 | Verified count; limit from [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/#configuration-limits) |
| Cron triggers | 5 (steps 15, 16, 17, step 18 staging, step 18 production) | 5 | Limit from [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits). At the limit: step 19 needs one step deleted first |
| Neon branches per project | 10 | 10 | [costs-and-cleanup](../docs/costs-and-cleanup.md#the-neon-branch-limit). Inferred count, please check in the console |

## Verification

- `npm run typecheck`, `bash scripts/check-architecture.sh`.
- `npx cf build --mode staging` and `--mode production`, then read `.cloudflare/output/v1/config.json`: each mode has its own Worker name, D1, KV, Hyperdrive, queue and Workflow names, and no staging id appears in production (and the reverse).
- Affected tests only, after asking: the tests run in mode `test`, so one quick file (e.g. `test/unit-logic.test.ts`) proves the config still loads. Full suite in CI after push.
- After deploys (prompt 3/4): `/mcp` returns 401 without a token on both URLs; discovery documents name each environment's own URL; a staging test user can't see any production company and the reverse; cross-tenant suite against staging before the production release.

## Later: adding a custom domain

- `domains` stays empty in production for the bootcamp. If the user buys a domain and adds it to the second Cloudflare account: set `domains: ["mcp.<domain>"]` and `BETTER_AUTH_URL` to it in the production entry, redeploy, and reconnect Claude and ChatGPT (tokens are issued for the old URL, so they stop working).
