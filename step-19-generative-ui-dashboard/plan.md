# Step 19: design of the intent-driven sales dashboard

Status: approved on 2026-12-23. No code yet: the work is split over prompts 3 to 5 (below).

## Why

Stockroom's customers' managers don't want to learn a dashboard. They want to ask "how did we do last quarter?" and get the right screen.

Before this step the server has four widgets, and each tool shows only its own. A KPI, a chart and a table can't share one screen, and drafts, imports and business questions are answered in text only.

## Decisions

| Question | Decision |
| --- | --- |
| How is a screen composed? | One new tool, `show_dashboard`. The model picks approved panels, and the server fills them |
| Forecast | Simple: the average of the last 3 complete months, applied to the next 3 |
| "Last quarter" | The company's fiscal quarter, from its settings. Calendar quarters if it has no settings |

## How it works

1. The user asks in plain language.
2. The model calls `show_dashboard` with a title, a period and 1 to 6 panels. It never sends numbers, HTML or SQL.
3. The server checks the input with Zod, takes the company from the verified token, and reads every panel's data itself.
4. One `dashboard` widget draws the panels. A client without widgets gets the same answer as text.

**Input**

- `title`: up to 80 characters.
- `period`: `this_month`, `last_month`, `this_quarter`, `last_quarter`, `this_fiscal_year`, `last_fiscal_year`, `last_12_months`, `all_time`, or `custom` with `from` and `to`.
- `panels`: 1 to 6, from the list below.

The server turns the period into dates (UTC), and the screen always shows them. A period still in progress is marked as partial.

## Approved panels

| Panel | Shows | Data from |
| --- | --- | --- |
| `kpis` | Revenue, orders, units and average order value, with the change from the period before | Neon |
| `chart` | Revenue by month, product, customer, category or city | Neon |
| `table` | Orders, biggest orders, lapsed customers, repeat customers or unsold products, at most 10 rows | Neon |
| `forecast` | The last 3 complete months and an estimate for the next 3, with the method written beside it | Neon |
| `draft` | The user's own draft order | UserState Durable Object |
| `imports` | The user's latest imports | Neon |
| `reports` | The status of the user's latest reports | Neon and the Workflow |

- **The order form is not a panel.** Entering an order is a frequent, fixed task, so `open_order_form` stays a screen of its own.
- **Forecast without enough data.** With fewer than 3 complete months of sales it says so and gives no number.
- **No KPI against the monthly target.** The target is in the company's currency and sales are in dollars, so comparing them would be wrong.

## Ten intents

| # | The user says | Tools | Skill | Screen |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` (`last_quarter`) | `sales-dashboard` | KPIs, chart by month, chart by product |
| 2 | "Show me last quarter's sales forecast" | `show_dashboard` (`last_quarter`) | `sales-dashboard` | KPIs, forecast |
| 3 | "How did we do last month? Do the monthly review" | `get_company_settings`, `show_dashboard`, `list_orders` | `monthly-sales-review` | KPIs, chart by product, chart by customer, then the orders table |
| 4 | "Who are our biggest customers, and who stopped ordering?" | `show_dashboard` (`all_time`, so "stopped" means no order in the 90 days up to the latest) | `sales-dashboard` | Chart by customer, table of lapsed customers |
| 5 | "What's selling and what isn't this year?" | `show_dashboard` (`this_fiscal_year`) | `sales-dashboard` | Chart by product, chart by category, table of unsold products |
| 6 | "Show my pending imports and my draft order" | `show_dashboard` | `sales-dashboard` | Imports, draft |
| 7 | "Show me November's orders" | `list_orders` | none | Orders table, with paging |
| 8 | "Chart revenue by month" | `get_sales_summary` | none | Sales chart |
| 9 | "I want to place an order for customer 5" | `open_order_form` | none | Order form |
| 10 | "Build me a 12-month sales report" | `generate_sales_report` | none | Report status |

**Which tool when.** The descriptions must say this plainly, because step 17's evals showed that overlapping tools make the model pick the wrong one:

- More than one view, or "how did we do": `show_dashboard`.
- One chart: `get_sales_summary`.
- A list of orders: `list_orders`.

## Security

- The company and user come only from the token. No panel has a field for either.
- An unknown panel or an extra field is refused (`z.strictObject`).
- The tool only reads: `readOnlyHint: true`, scope `stockroom:read`. Nothing is written from the dashboard.
- Customer and product names are drawn by React as text, and the tool is listed in `UNTRUSTED_OUTPUT`.
- Drafts, imports and reports are the caller's own, as in the tools that show them today.
- When the user changes the period in the widget, it calls the server again, and tells the model with `updateModelContext`.

## The work, by prompt

**Prompt 3: the widget library**

- `widgets/src/shared/components/`: KPI card, table, chart, form and report, taken out of the existing widgets rather than written again: `Columns`, `Bars` and `Tooltip` from `sales-chart`, the table from `orders-table`, and `Message`, which every widget has its own copy of.
- The four existing widgets use these components and behave as before.
- New `widgets/src/dashboard/`, with its entry in `src/widgets/resources.ts`.
- New `src/schemas/dashboard.ts`: the input and output schemas, shared by the tool and the widget.

**Prompt 4: tools and skills**

- New `src/sales/period.ts`: a period to dates. A pure function that is given today's date, so it can be tested.
- New `src/sales/dashboard.ts`: each panel's data. It reuses `GROUP_SQL` and `TOTALS_SQL` (`src/sales/summary.ts`), `QUESTIONS` and `LINES` (`src/sales/questions.ts`), `readSettings`, `recentImports`, `recentReportRuns` and `userStateFor`.
- New `src/tools/show-dashboard.ts`, registered in `src/server.ts`.
- All sales panels are read in one `forTenant` transaction, so their numbers agree.
- If the draft, imports or reports can't be read, only that panel shows an error.
- New skill `src/skills/sales-dashboard/SKILL.md`. `monthly-sales-review` makes one `show_dashboard` call instead of three chart calls.
- Updated descriptions for `get_sales_summary`, `list_orders` and `answer_business_question`.

**Prompt 5: evaluation**

- 20 realistic requests, each with the expected tool and panels. The ten intents above are part of the set.

## Tests

- **Period:** fiscal years starting in January, April and July, the turn of the year, leap years.
- **Forecast:** numbers worked out by hand, and too little data.
- **Panels:** an unknown type, 7 panels, an extra field, one panel failing.
- **Totals:** the dashboard's equal `get_sales_summary`'s for the same dates.
- **Tenant isolation:** company A asks for every panel type and gets nothing of company B's. Two users of one company never see each other's drafts, imports or reports.
- **Existing tests to update:** the tool count (27 to 28) in `test/architecture.test.ts` and `test/input-limits.test.ts`, `ATTEMPTS` in `test/tenancy/tools.test.ts`, and the widget, skill and eval-set tests.
- **In the clients:** after the deploy, intents 1 and 6 in Claude and in ChatGPT must give two different screens. Those are the step's screenshots.

## Known limits

- The forecast knows nothing of seasons or trends. The screen calls it an estimate.
- Each widget is one file of about 465 KB, so no chart library is added.
- A client's model may never read a skill, so the rules that matter are in the tool's description too.
