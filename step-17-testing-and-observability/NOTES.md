# Step 17 notes: testing, evals and observability

Live server: https://learn-mcp-step-17.fde-bootcamp-1-2.workers.dev/mcp
Route: FDE Hackathon, on my own

## Test plan (prompt 2)

| Kind | What it catches that the others don't | Where |
| --- | --- | --- |
| Unit tests | A wrong edge case in one function, in milliseconds, with the exact input that breaks it | `test/unit-logic.test.ts` (event filters, report totals and months, progress text, widget number formats) |
| Integration tests over MCP | Sign-in, scopes, validation, routing and row-level security working together, as a real client calls | `test/two-users.test.ts` plus the earlier suites (`test/tenancy/`, `test/*-tools.test.ts`) |
| Eval set | A description change that makes the model choose the wrong tool or arguments, while every test still passes | `evals/tool-choice.json`, `npm run evals`, manual pass in `evals/results.md` |

## Unit and integration tests (prompt 3)

- `test/unit-logic.test.ts`: 26 tests of pure functions, no network.
- `test/two-users.test.ts`: 10 tests over MCP. Ana (company A admin) places an order, builds a draft and starts a report. Amir (same company, another user) sees the company's order but not Ana's draft, report run or `list_orders` cursor. Bilal (company B, enterprise tier) sees none of it, and A sees nothing of B.
- Result: 36/36 pass.
- Mutation check: three planted bugs (the draft object named per company instead of per user, report runs read without the user filter, a year-end bug in `monthsBetween`) failed exactly the 4 tests that should fail (32/36). After restoring the code: 36/36.

## Evals (prompt 4)

### Done by hand: no Claude API credits

I have no paid Anthropic API key (and no paid OpenAI key), so the automated run never ran. `npm run evals` is written and ready (`evals/run-evals.ts`): part 1 sends each request with the tools from staging's `tools/list` to the Claude API and checks the chosen tool and arguments without running anything; part 2 runs the read-only cases with staging attached through the MCP connector, with every write tool switched off. Without `ANTHROPIC_API_KEY` it stops before any request and spends nothing.

As the step's checklist and [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md) allow, a complete manual pass replaces it: all 30 requests in claude.ai (or Claude Desktop) and in ChatGPT, with first-try and final results in `evals/results.md`. Its limit: a manual pass does not run by itself after each change, so I repeat it whenever a tool description changes.

What still runs for free, in CI: `test/eval-set.test.ts` checks the eval set against the server's real `tools/list` (every expected tool exists, every expected argument fits that tool's input schema, every widget is the tool's real page, the connector run holds only read-only tools, and new tools can't be left out of the set unnoticed).

### Tool-set review

With no API results, the review used the eval set's overlap cases and the tool descriptions. My decision on each:

| Overlap | Eval cases | Decision |
| --- | --- | --- |
| `start_sales_report` and `generate_sales_report` started the same report Workflow | 24, 25 | **Removed `start_sales_report`.** `generate_sales_report` gives a client without Tasks the same `run_id` answer, so nothing was lost. Its helpers moved to `src/tools/begin-sales-report.ts`. |
| `answer_business_question` had `monthly_revenue`, `top_products` and `best_customers`, which `get_sales_summary` also answers with a chart | 2, 3, 4 | **Dropped those three questions.** It keeps the seven only it answers. |
| `describe_schema` and `compare_designs` (step 5 teaching tools) | 11, 12 | **Kept both.** |
| "What's new?": `list_recent_events` and `list_orders` | 17 | **Sharper descriptions.** `list_recent_events` is the tool for "what's new / since / any new orders / did we hit our target"; `list_orders` says it is not. |

Also fixed: `get_report_status` and `approve_report` named only `start_sales_report` as the source of a `run_id`.

### Manual pass

Full results per client are in `evals/results.md`. Both passes ran on 2026-12-19 against the deployed step 17 server, each in a different company.

| Client | First try | Final | Misses |
| --- | --- | --- | --- |
| claude.ai | 25 / 30 | 27 / 30 | 12 (never chose `compare_designs`), 28 and 30 (checked first, then asked for details), 22 and 26 (fixed by rerunning in a new chat) |
| ChatGPT | 28 / 30 | 28 / 30 | 21 and 29 (read first, then called the right tool second) |

What I learned from it:

- The first Claude pass ran all 30 requests in one chat, and earlier answers changed later choices. Each request needs its own chat.
- Case 28 was wrong: it asked to remove someone who was not a member, so the right behaviour was not to call `remove_member`. I changed it to a real member and declined the confirmation.
- Most misses were a read-only check before a write (look at the draft, the settings or the members first). The first-tool rule counts that as a miss, so I count it the same way in both clients.
- The one real description problem is `compare_designs`: Claude answered the spreadsheet question with `answer_business_question` twice, while ChatGPT chose `compare_designs`.

## Observability (prompt 5)

- Every tool call writes one `tool_call` JSON line: tool, request id, trace id, company, user, role, tier, duration, result and error type. It never holds a token, an email or the tool's arguments. A refused or failed call goes to the error stream.
- Workers Logs and traces are on, with every request sampled (`cloudflare.config.ts`).
- Custom spans: `tool <name>`, `db <binding>` and `db connect`, `queue send ...`, `queue consume ...`, and `workflow create/status/approve/confirm/terminate`.
- `OBSERVABILITY.md` explains where each signal lives and what to check when something breaks.
- `test/observability.test.ts`: 8 tests. All 10 affected test files pass.

## Architecture rules (prompt 6)

- `ARCHITECTURE.md` holds five rules, each one my decision: only the tenant module opens a transaction and sets the tenant; only the tenant helpers build KV keys and Durable Object names; one secrets module reads secrets from env; tools never import the database driver; no tool or schema takes a company or user id.
- `scripts/check-architecture.sh` (`npm run check:architecture`) checks them. It exits 2 when a folder is missing or a search fails, and its top comment lists what a text search cannot catch.
- To show it works, I added a direct `pg` import to one tool: the check failed (rules 4a and 4b), and I undid the edit. Planted KV mistakes failed rule 2b in the same way.

## CI, deploy, logs and traces (prompt 7)

### CI

`.github/workflows/step-17-tests.yml` runs on every push to any branch, in two jobs:

- `architecture`: `bash scripts/check-architecture.sh`. It needs no install and no secrets, so a crossed boundary fails in seconds even if the long test job fails.
- `test`: the typecheck, the widget build, the retrieval question set, then every other test.

At first the test job made two Neon branches per run, like local runs, and took about 45 minutes, often failing on a dropped Neon connection. I saw another learner's CI run every test against a Postgres container on the runner, so I moved ours to the same: a `pgvector/pgvector:pg17` service container, and a second road in `test/global-setup.ts` that makes the shared and enterprise test databases there (with Neon's role names) when `TEST_POSTGRES_URL` is set. Every test still runs, against real Postgres, but nothing crosses the internet and CI needs no Neon secrets. Local runs still use Neon branches. The first run failed only `db.test.ts`, which expected the database to be named `neondb`; it now expects the run's own database. After that: 739 / 739 in under 3 minutes.

### Before the deploy

- Full suite: 740 / 742 pass (60 files). The 2 failures came at the moment Neon dropped the connection ("socket has been closed"). Rerunning the two files gave 19 / 20, with a different test hit by the same drop, and that test then passed alone.

### Deploy

- The step 17 Worker was new, and Cloudflare refuses to set secrets on a Worker that does not exist yet. So the first deploy took them from a git-ignored file, holding only the two secrets: `npx cf deploy --secrets-file .env.deploy`.
- The `/mcp` endpoint answers 401 without a token, and the OAuth discovery documents answer 200.
- `find_products` first failed because the step 17 production branch had no product embeddings. `npm run embed -- <org id> company-a --prod` (Claude's company) and `company-b` (ChatGPT's company) loaded 15 policy passages and 16 product descriptions each.

### Reading the logs, a trace and the metrics

Run these from the step folder. From the repo root, cf picks another Cloudflare account.

- Live logs: `npx cf observability tail --worker learn-mcp-step-17`
- Tool calls: `npx cf o11y telemetry query --view events` with a filter on `event` equal to `tool_call` (and on `orgId` for one company)
- One trace: the same query with a filter on `$metadata.traceId` gives every span of one request
- Metrics: `--view calculations` with `count`, `avg` and `p99` of `durationMs`, grouped by `tool`

A `list_orders` call from Claude, as a trace:

```
POST  3909 ms
  d1_all  ~245 ms  x3           (Better Auth: token, keys, membership)
  db HYPERDRIVE  996 ms  ok     (tenant check)
  tool list_orders  2153 ms  ok
    durable_object_subrequest  324 ms   (read limit)
    db HYPERDRIVE  1099 ms  ok
    db HYPERDRIVE  1008 ms  ok
```

Most of each request is opening a connection to Neon, about one second each time.

### Found, not fixed

- Every run of the one-minute outbox sweeper logs a `db_connection_error` ("socket has been closed") while the run itself ends `ok`. Most of the error-level events in the logs are these. It was already there before this step, and it is left for later.
- The eval pass changed real data in both companies: new orders, report runs, an invitation, the currency set to PKR, and (in one company) a new playbook target.

### Screenshots

- `claude.png`: a Claude chat calling the server's tools, with the orders table widget.
- `chatgpt.png`: a ChatGPT chat calling the server.
- `evals-results.png`: the totals and misses in `evals/results.md`.
- `trace.png`: a trace of an `answer_business_question` call in the Cloudflare dashboard, with the `tool`, `db HYPERDRIVE` and `db connect` spans.
- `ci.png`: the passing CI run, `architecture` (7 s) and `test` (2 min 56 s): retrieval set 3 / 3, then 739 / 739 tests in 59 files.

## Reflection

- **What I learned:** tests prove how the code works; evals show how the AI's output is, whether it calls the right tool. If I update a tool description, I have to run the evals again.
- **What was hard, and how I got past it:**
  - Tests failing because Neon dropped the connection, not because of my code. I read the error lines ("socket has been closed"), reran only the failed files, and they passed.
  - The first deploy refused to start: a new Worker can't get secrets before it exists. I put only the two secrets in a git-ignored file and deployed with `--secrets-file`.
  - I ran all 30 eval prompts in one chat, so earlier answers changed later tool choices. I reran the misses, each in a new chat.
  - Eval case 28 asked to remove someone who was not a member, so the model was right not to call `remove_member`. I changed the case to a real member and declined the confirmation.
