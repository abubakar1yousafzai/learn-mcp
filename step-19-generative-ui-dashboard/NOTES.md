# Step 19 notes: generative UI dashboard

Live server: https://learn-mcp-step-19.fde-bootcamp-1-2.workers.dev/mcp

## What I built and how to run it

The user asks a question in plain language, and the model answers with one screen made for that question.

- **`show_dashboard`**: the model chooses a period and 1 to 6 approved panels (`kpis`, `chart`, `table`, `forecast`, `draft`, `imports`, `reports`). The server checks the choice, takes the company from the token and fills in every figure. The model never sends a number, HTML or SQL.
- **A shared widget library** (`widgets/src/shared/components/`): KPI card, chart, table, form and report, used by all five widgets.
- **Two skills**: `sales-dashboard` says which panels fit which question, and `monthly-sales-review` now makes one dashboard call where it made three chart calls.
- **An evaluation** (`evals/dashboard.json`): 20 requests with the expected tools, panels, period and widget, and a recorder that grades what the tester saw.

```bash
npm run dev                                  # local server
npm run check:architecture                   # boundary rules
npm run evals:dashboard -- claude --quick    # record the short round in Claude (or chatgpt)
```

The design and the ten example intents are in [plan.md](plan.md).

## My decisions

- **One `show_dashboard` tool, not one tool per panel.** Each tool shows only its own widget, so separate tools could not put KPIs, a chart and a table on one screen.
- **The forecast is a simple average** of the last 3 complete months, carried onto the next 3. Anyone can check it with a calculator, and the screen calls it an estimate.
- **Quarters and years are the company's fiscal ones**, or calendar ones when the company has no settings.
- **No KPI against the monthly target.** The target is in the company's currency and sales are in dollars, so comparing them would be wrong.
- **"Who stopped ordering?" uses all dates.** My plan said the last 12 months, but that showed an empty table: the sample's orders all fall inside those months. With all dates, a customer has stopped when they have no order in the 90 days up to the latest one, and three customers show.
- **No staging environment in this step**, and the outbox sweeper runs every 30 minutes, so the free Neon database can sleep.
- **A short evaluation of 7 requests instead of all 20**, to keep database use low. The 7 cover every widget and every panel type. They say less than 20 would about how often the model chooses well.

## Generative UI or fixed UI?

**What this rests on.** Building the step, its automated tests, the SQL run on the sample data, the widgets drawn in a browser with made-up data, and a first round in Claude on the live server on 2026-12-23. In the 7 requests of the short round, Claude chose the right tool and screen each time. In ChatGPT 2 requests are recorded: the forecast passed and the monthly review failed. That is too few to say how often a model chooses well.

### Where generative UI worked well

| Case | Why |
| --- | --- |
| Questions that cross subjects: "who are our biggest customers, and who stopped ordering?" | The answer is a chart beside a table. No existing screen had both, and it took no new page. |
| The user's own work: "my pending imports and my draft order" | The imports are in Neon and the draft is in a Durable Object. One request puts them side by side. |
| Many questions from few parts | 7 panel types, with 5 chart groupings and 5 tables, cover questions I did not plan a screen for. |
| Clients without widgets | The same call returns the same figures as text. |

It worked because the freedom is small. The model chooses from a list, and the server does the rest. That also keeps the security simple: a panel has no field for a company or a user.

### Where a fixed UI is better

| Case | Why | What I did |
| --- | --- | --- |
| Placing an order | It writes data. The fields, checks and confirmation must be the same every time. | Kept `open_order_form` separate. It is not a panel. |
| The monthly review | Managers compare one month with the next, so the layout must not change. | The skill fixes the panels and their order. Claude followed it. ChatGPT did not: it left out the orders table and showed customers who stopped ordering in place of the customer chart. |
| Paging through orders | It needs sorting and paging. A dashboard table stops at 10 rows. | Kept `list_orders` with its own table. |
| Approving a report | It is one fixed procedure with a role check. | Kept the report tools. The dashboard only shows a report's status. |
| Figures someone checks every day | Asking again each morning is slower than opening a page, and the model might choose other panels. | Not built. For a client I would add a saved view. |

### What generative UI cost

- **A valid screen can still mislead.** The "who stopped ordering?" screen passed every type check, and its empty table said that no customer had stopped. Only running it on real rows showed the problem.
- **Tools overlap.** A chart can come from `get_sales_summary` or `show_dashboard`, so each description has to say when to use the other.
- **Layout is harder to get right.** In Claude, the "customers who stopped ordering" table was wider than its panel, so the money column needed scrolling. A fixed page would have been laid out for that table. I fixed it after the test: tables now take a whole row. Six minutes after that deploy, a new chat in Claude still drew the old layout, so the client probably keeps a copy of the widget.
- **Testing is harder.** A fixed page has one layout to check. Here I test the panels, the limits and the isolation, and the model's choices need their own evaluation.
- **The same question may not give the same screen.** The monthly review gave one screen in Claude and another in ChatGPT. A skill can't fix a layout in a client that doesn't follow it.
- **A panel can be right in one period and misleading in another.** With last month as the period, "customers who stopped ordering" listed people who ordered as late as 30 October. I fixed it after the test: with such a period the title is now "Ordered before this period, not in it".

### My rule from this step

Use generative UI to **read and explore**, when the question is not known in advance. Use a fixed UI to **write, approve, or repeat** the same task.

## Tenant isolation

- The company and the user come only from the token. An extra field in the dashboard's input, such as a company id, is refused.
- The cross-tenant suite asks for every panel type as each company and looks for any trace of the other, on both the shared and the dedicated database. It passes in CI.
- Two users of the same company never see each other's draft or reports on the dashboard.

## Checks

| Check | Result |
| --- | --- |
| Architecture check, type check and all tests in CI (commit `afa8107`) | Pass |
| Dashboard SQL on the sample company, read only | Every chart grouping adds up to the same revenue as the KPIs |
| Widgets in a browser, with made-up data | 22 of 22 checks |
| Evaluation in Claude | The short round: 7 of 20 run, 7 pass ([results](evals/dashboard-results.md)) |
| Evaluation in ChatGPT | 2 of 20 run: 1 pass (forecast), 1 fail (monthly review) |
| Screenshots, all showing the widget from before the two layout and title fixes | Claude: `claude.png` (biggest and lapsed customers, in a new chat, with the `sales-dashboard` skill loaded) and `claude-1.png` (my work in progress), two questions with two different dashboards. ChatGPT: `chatgpt.png` (forecast) and `chatgpt-1.png` (monthly review), also two different dashboards |

## Your Own Words:
- What I learned: in step 9 the chart and the table code sat inside separate widgets, so one question that needed both made two tool calls and showed two separate screens. Now one question gives one screen. I also saw how the skill and the tool descriptions let the model itself bring the screen that fits the user's question.
