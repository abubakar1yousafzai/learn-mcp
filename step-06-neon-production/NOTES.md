# Step 06 notes

**Live server:** https://learn-mcp-step-06.fde-bootcamp.workers.dev/mcp (deployed 2026-12-06, version `67fb4526`)

## Branches and roles

| Neon branch | Used for | Reached by |
| --- | --- | --- |
| `step-06` (made from `step-05`) | Production | The deployed Worker, through Hyperdrive config `learn-mcp-step-06-db` |
| `step-06-dev` (made from `step-06`) | Development | `npm run dev`, through the local Hyperdrive string in `.env` |
| `test-run-...` (one per `npm test`) | Tests | The tests' own HYPERDRIVE binding; deleted after the run |

| Role | Who uses it | What it may do |
| --- | --- | --- |
| `neondb_owner` | Me, through `npm run db:migrate` and `npm run db:seed` (strings in `.env.migrate`) | Owns the tables, runs migrations and seeds |
| `stockroom_app` | The Worker, and only the Worker | Read the five business tables, insert into `orders` and `order_items`, read `staging.flat_sales`. Nothing else |

`stockroom_app` is made by migration `db/migrations/0005_connector_role.sql`, not in the Neon console. A role made in the console or the API joins `neon_superuser`, which has BYPASSRLS, so row-level security would never apply to it. `test/roles.test.ts` fails if the role has BYPASSRLS, is a superuser, belongs to any role, has a write right beyond the two inserts, or can create, alter, drop, update, delete or truncate.

## What pooling changes

Before this step, every tool call opened a new connection from the Worker straight to Neon: TCP, then TLS, then a Postgres login, across the internet, then the query, then close. That costs several round trips per call, and each call held one of Neon's connections while it ran.

With Hyperdrive:

- The Worker connects to Hyperdrive, which runs in Cloudflare's network next to it. Hyperdrive keeps a pool of connections to Neon already open and logged in, so a call skips the TLS and login round trips to Neon.
- Neon sees a small, steady number of connections (about 20 on the free plan) however many tool calls arrive at once, instead of one per call.
- The Worker holds no connection string or password. The HYPERDRIVE binding gives it a local string; the real one, with the password, lives in the Hyperdrive config.
- Pooling is in transaction mode: a connection is lent for one transaction, then RESET and handed to someone else. So nothing set on a connection outlives the transaction. The company must be set inside every transaction (`set_config('app.tenant_id', $1, true)` in prompt 6), never once per connection, or the next caller on that connection could inherit it.
- Locally, `npm run dev` connects straight to `step-06-dev` with no pool, so local timings are not production timings.

## Why Hyperdrive's query caching is off

Hyperdrive can cache the answers to read queries for up to a minute. It decides that two queries are "the same" from the SQL text and its parameters. It does not see `app.tenant_id`, the company set for the transaction.

Row-level security works by changing which rows the same SQL returns, depending on that setting. So a query that leans on row-level security alone, for example `select * from orders order by order_date desc limit 20`, has the same text and parameters for every company. With caching on, company A runs it, the answer is cached, and company B's identical query gets company A's orders from the cache without ever reaching Postgres, where the policy would have stopped it (book lesson 19.9).

Our queries also filter on `org_id = $1`, which makes the parameters differ per company, but a guarantee shouldn't depend on every query remembering that. A second reason: writes never clear the cache, so a new order from `create_order` could be missing from `list_orders` for up to a minute. The config is created with `--caching-disabled`.

## Row-level security

Migration `db/migrations/0006_row_level_security.sql` turns on row-level security on all five business tables (`categories`, `customers`, `products`, `orders`, `order_items`):

- `ENABLE` and `FORCE ROW LEVEL SECURITY` on each table.
- One policy per table, `tenant_isolation`, for all roles (`TO public`) and all commands, with `USING (org_id = current_setting('app.tenant_id', true))` and the same `WITH CHECK`.
- With no company set, `current_setting(..., true)` is NULL, so a query sees no rows and may write none. Checked on `step-06-dev` as `stockroom_app`: 0 orders with no company set, 130 with `org_demo` set, 0 again after the commit.

**`forTenant(ctx, fn)`** in `src/db/tenant.ts` is the only way a tool reaches Neon. It opens a transaction, runs `select set_config('app.tenant_id', $1, true)` with the company from the verified token as a parameter, runs the tool's queries, and commits (or rolls back on any error). `true` makes the setting last only for that transaction, which matters because Hyperdrive hands the same connection to someone else afterwards. Every tool still filters `where org_id = $1` too.

**The owner scripts.** FORCE applies the policies to the tables' owner too. So `db/seed.ts` now reads the demo rows with the company set to `org_demo`, then switches the setting to the target company in the same transaction and writes. One `INSERT ... SELECT` can't do both, because one statement sees only one setting. Migration files that touch rows must set the company at their top (noted in `db/migrate.ts`).

One thing I found: on Neon, `neondb_owner` has **BYPASSRLS** (from `neon_superuser`), and BYPASSRLS skips policies even with FORCE. So FORCE doesn't actually bind our owner here. It would bind an owner without BYPASSRLS. The scripts set the company anyway, so they don't depend on it. The Worker's role has no BYPASSRLS, which is what matters.

## Gaps row-level security doesn't cover (lesson 19.10)

| Gap | What closes it | Checked by |
| --- | --- | --- |
| "Not found" reveals another company's row | `list_orders` and `create_order` give the same answer for a missing id and another company's id | `test/data-matrix.test.ts`, `test/orders-tools.test.ts`, `test/create-order.test.ts` |
| A `SECURITY DEFINER` function runs with its owner's rights (and the owner has BYPASSRLS) | None exist; `alter default privileges revoke execute on functions from public` so a new one isn't callable by default | Matrix test: the connector can execute no SECURITY DEFINER function outside `pg_catalog` |
| A view without `security_invoker`, or a materialized view, reads with its owner's rights | None exist; grants are table by table | Matrix test: the connector can read no such view |
| `TRUNCATE` ignores row-level security | The connector never had it; 0006 revokes it from the owner too | `test/roles.test.ts` (connector), matrix test (owner) |
| Rows in logs and errors | `src/db/log-error.ts`: for a Postgres error, only its code and the table, column and constraint names reach the log, never the message or `detail`, which can hold values. Tool errors never repeat database text | `test/log-safety.test.ts` (including a real Postgres error that echoes a value) |
| A query outside a company transaction | Only `src/db/` may import the connection | `test/architecture.test.ts` |

## The data matrix and the planted bugs (lesson 19.12)

`test/data-matrix.test.ts` seeds two companies, A and B, with the same sample data (so they share every id), and gives B one extra row in every table, all named "B-Only". Acting as A, it checks:

1. **Every table**, as `stockroom_app` with A's company set and no `WHERE`: only A's rows, the exact count. With no company set: nothing at all. Writing a row in B's name: refused by `WITH CHECK`.
2. **Every tool**: all 10 business questions, all 4 design comparisons, `describe_schema`, `get_sales_summary` three ways, and every page of `list_orders`. There must be no B-Only name in any answer, and A's own counts and totals must be exact. `create_order` with B's customer or product must say "not found", exactly as it does for an id that doesn't exist.
3. **The query check**: the same tool calls again, but with the Worker connecting as `neondb_owner`, which has BYPASSRLS. The answers must be identical to step 2. With row-level security out of the way, only each query's own `org_id = $1` keeps B's rows out.

I planted three bugs, ran `test/data-matrix.test.ts` and `test/architecture.test.ts` with each one, then removed it:

| Planted bug | What failed | Caught by |
| --- | --- | --- |
| 1. The `orders` policy with `WITH CHECK (true)` | "A can't write an order in B's name (WITH CHECK)" (1 of 23 failed) | **The matrix** (table writes) |
| 2. `get_sales_summary` using `withDb` directly, outside `forTenant` | "counts and totals are exactly A's own" (the summary saw no rows, because no company was set), both architecture tests, and the query check (4 of 23 failed) | **The matrix** (tool totals), and **the architecture test** before anything runs |
| 3. `list_orders` joining customers without `org_id` (`join customers c on c.customer_id = o.customer_id`) | Only "every query filters by company on its own" (1 of 23 failed). Every matrix test passed | **The query check only** |

Why the matrix can't catch bug 3: under row-level security, B's customers are invisible to A's transaction anyway, so the join only ever finds A's customer, and the answer is right. The bug is still real: the query relies on one guard instead of two, and it would leak the day a policy is wrong, dropped, or the query runs as a role with BYPASSRLS. With the policies bypassed, the join matched both companies' customer with the same id, and the answer changed.

A policy with no `WITH CHECK` at all wouldn't be bug 1: PostgreSQL then checks new rows with the `USING` expression, so it still refuses B's rows. Only an explicit `WITH CHECK (true)` opens writes.

## Deploy

1. `npm run db:migrate -- --prod`: applied `0006_row_level_security.sql` to `step-06` (0001 to 0005 had already run).
2. `npx wrangler deploy --secrets-file .env.deploy`: the first deploy of a new Worker with `secrets.required` must bring its secrets, because `wrangler secret put` needs the Worker to exist. `.env.deploy` (git-ignored) holds only a fresh `BETTER_AUTH_SECRET`, not the one in `.dev.vars`. Not `.env`, which holds the local Hyperdrive string and would have been uploaded too.
3. Smoke checks: `/mcp` without a token answers 401 with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`; the discovery documents answer; `wrangler secret list` shows only `BETTER_AUTH_SECRET`; step 05 is still live.

## Prompts to try in Claude and ChatGPT

After connecting, signing up and creating a company, the company is seeded with the sample data (`npm run db:seed -- <org id> --prod`).

Paging through orders:
- "Show me our 5 most recent orders."
- "Show me the next 5." (the model passes `next_cursor`)
- "List every order from May 2026, 10 at a time." then "Keep going until you reach the end."
- "Which orders included Nitrile Gloves this year?" (the model finds the product id with `get_sales_summary` first)

Summaries:
- "Give me our sales by month for the last 6 months."
- "Who are our top 5 customers by revenue, and how much do all the others add up to?"
- "Which 3 products earned the most between March and May 2026?"

Creating an order:
- "Create an order for Blue Door Bakery: 2 boxes of Nitrile Gloves (100) and 1 pack of Compostable Lid (50)." (the model should look up the ids, confirm with me, then call `create_order`)
- "Show me that order in the list." (it should be first in `list_orders`)
- "Create an order for customer 999999." (a clear "not found in your company" error, nothing saved)

## How to confirm the requests went through Hyperdrive

1. **There is no other way to the database.** The Worker's only secret is `BETTER_AUTH_SECRET` (`npx wrangler secret list`). It has no connection string, and `src/db/client.ts` reads `env.HYPERDRIVE.connectionString` only. The deploy output lists `env.HYPERDRIVE (3a510c1c...)` as a binding.
2. **Hyperdrive's own metrics.** Cloudflare dashboard, Workers & Pages (Compute), Hyperdrive, `learn-mcp-step-06-db`, Metrics: the query count and latency rise when you try the prompts above, and the cache hit ratio stays at 0, because caching is disabled.
3. **Neon's side.** As the owner on `step-06`, `select usename, application_name, client_addr, state from pg_stat_activity where usename = 'stockroom_app'` shows the pooled connections Hyperdrive keeps open as `stockroom_app`, from Cloudflare addresses, still there between tool calls. Without Hyperdrive, each call would open and close its own connection.
4. **The Worker's logs.** `npx wrangler tail learn-mcp-step-06` shows each `tools/call` while you try the prompts.

## Reflection

**What I learned.** Two things mainly: row-level security and the data matrix. Before this step I thought adding `where org_id = ...` to every query was enough. Now I get why the database itself should refuse the rows, so one missed filter in the code doesn't leak another company's data. The data matrix was new for me too. You put rows for two companies in, call every tool as company A, and check that nothing from B ever shows up. It's a simple idea, but it gave me a lot more confidence than just reading the code.

**What was hard.** First, the role powers on Neon. I wanted the migration to turn BYPASSRLS off on the role, but Neon doesn't let a normal role change that, not even to switch it off. So I changed the migration to stop with an error if the role already has those powers, instead of trying to fix it. I also found out the owner role (`neondb_owner`) has BYPASSRLS, which means RLS doesn't apply to it at all. That's why the Worker has to use its own role.

Second, bug 3, the customers join without `org_id`. I planted it and expected the data matrix to catch it, but it didn't. Because RLS was already hiding company B's customers, the answer still looked right. Only the query check caught it, because it runs the same query as the owner, where RLS is bypassed. That's when I understood that different tests catch different bugs, and passing one kind of test doesn't mean the query is correct.

**What I'll learn next on my own.** I want to go back to the book and read the RLS and data matrix lessons properly, in more detail, so I understand them fully and not just well enough to finish this step.
