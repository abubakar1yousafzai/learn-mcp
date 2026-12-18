# Step 17 notes: testing, evals and observability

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

Results per client go in `evals/results.md`.
