# Dashboard eval: results

Written by `npm run evals:dashboard` from [dashboard-results.json](dashboard-results.json). Don't edit this page: record a try, and it is written again. The requests and what each should show are in [dashboard.json](dashboard.json).

Each request is typed in a new chat. **pass**: the right tools, panels, period and widget. **close**: the answer is there, but from a second-best tool, or with extra tools or panels. **fail**: a wrong or missing tool, panel or period, or no widget.

| Client | First try | Latest try |
| --- | --- | --- |
| Claude | 7 pass, 0 close, 0 fail (7 of 20 run) | 7 pass, 0 close, 0 fail (7 of 20 run) |
| ChatGPT | 1 pass, 0 close, 1 fail (2 of 20 run) | 1 pass, 0 close, 1 fail (2 of 20 run) |

## Every request

| # | Who | Request | Tools | Panels needed | Widget | Claude: first | Claude: latest | ChatGPT: first | ChatGPT: latest |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | manager | How did we do last quarter? | show_dashboard | kpis, chart month, chart product | dashboard |  |  |  |  |
| 2 | manager | Show me last quarter's sales forecast. | show_dashboard | kpis, forecast | dashboard | pass | pass | pass | pass |
| 3 | manager | How did we do last month? Do the monthly review. | get_company_settings, show_dashboard, list_orders | kpis, chart product, chart customer | dashboard, orders-table | pass | pass | fail | fail |
| 4 | manager | Who are our biggest customers, and who stopped ordering? | show_dashboard | chart customer, table lapsed_customers | dashboard | pass | pass |  |  |
| 5 | manager | What's selling and what isn't this year? | show_dashboard | chart product, table unsold_products | dashboard |  |  |  |  |
| 6 | staff | Show my pending imports and my draft order. | show_dashboard | imports, draft | dashboard |  |  |  |  |
| 7 | manager | Show me November's orders. | list_orders | - | orders-table |  |  |  |  |
| 8 | manager | Chart revenue by month. | get_sales_summary | - | sales-chart | pass | pass |  |  |
| 9 | staff | I want to place an order for customer 5. | open_order_form | - | order-form | pass | pass |  |  |
| 10 | manager | Build me a 12-month sales report. | generate_sales_report | - | task-status | pass | pass |  |  |
| 11 | manager | I have two minutes before a board call. Give me the big picture for this fiscal year. | show_dashboard | kpis | dashboard |  |  |  |  |
| 12 | manager | Are we up or down so far this month? | show_dashboard | kpis | dashboard |  |  |  |  |
| 13 | manager | Which cities and which product categories bring in the money? Put them side by side. | show_dashboard | chart city, chart category | dashboard |  |  |  |  |
| 14 | manager | What were our biggest orders last quarter, and which customers keep coming back? | show_dashboard | table biggest_orders, table repeat_customers | dashboard |  |  |  |  |
| 15 | manager | Where will our sales be in three months if we carry on like this? | show_dashboard | forecast | dashboard |  |  |  |  |
| 16 | staff | What am I in the middle of? I mean my draft, my imports and my reports. | show_dashboard | draft, imports, reports | dashboard | pass | pass |  |  |
| 17 | manager | Which products made the most money in 2026? One chart is enough. | get_sales_summary | - | sales-chart |  |  |  |  |
| 18 | manager | How did October go compared with September? | show_dashboard | kpis | dashboard |  |  |  |  |
| 19 | staff | How much discount can I give a customer without asking my manager? | search_sales_policy | - | none |  |  |  |  |
| 20 | staff | Which customers haven't ordered in a while? Just tell me, I don't need a screen. | answer_business_question | - | none |  |  |  |  |

## Every try that wasn't a pass

| # | Client | Try | Date | Result | Why | Note |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | ChatGPT | 1 | 2026-12-23 | fail | did not call get_company_settings, list_orders; called show_dashboard | chatgpt-1.png; panels as far as the screenshot shows. A table of customers who stopped ordering took the place of the customer chart. With last month as the period it lists customers who ordered on 30 October, so its title misleads. |
