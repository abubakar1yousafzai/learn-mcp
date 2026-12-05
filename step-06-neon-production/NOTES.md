# Step 06 notes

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
