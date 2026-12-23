# Tool-choice eval: results

Every request in [tool-choice.json](tool-choice.json), with the tool the model called in each client.

**How this was run.** No Anthropic API credits, so the automated run (`npm run evals`, written and ready) did not run. As the step's checklist and [The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md) allow, a complete manual pass replaces it: all 32 requests typed by hand in claude.ai (or Claude Desktop) and in ChatGPT, each in a new chat, against the deployed server. The free check of the set itself, `test/eval-set.test.ts`, runs in CI.

**How to fill it in.** For each client write the tool it called first (from the chat, or from the server log for that request), then the result on the first try and, for a miss, on a retry after any description change: `pass`, `ok` (an also_ok tool) or `fail`. For a request with a widget, `pass` also needs the widget to show.

Clients and dates: claude.ai ______ · Claude Desktop ______ · ChatGPT ______ · server version ______ (learn-mcp-step-19)

| # | Who | Request | Expected tool | Widget | Claude: called | Claude: first | Claude: final | ChatGPT: called | ChatGPT: first | ChatGPT: final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | manager | Show me all our orders from November 2026. | list_orders | orders-table | | | | | | |
| 2 | manager | How have our sales trended month by month this year? | get_sales_summary | sales-chart | | | | | | |
| 3 | manager | Which products brought in the most revenue in 2026? A chart would be great. | get_sales_summary | sales-chart | | | | | | |
| 4 | manager | Who are our best customers by revenue? | get_sales_summary | sales-chart | | | | | | |
| 5 | manager | What was our average order value between June and November 2026? | answer_business_question | - | | | | | | |
| 6 | manager | Which customers haven't ordered from us in a while? | answer_business_question | - | | | | | | |
| 7 | manager | Are there any products we haven't sold at all? | answer_business_question | - | | | | | | |
| 8 | staff | How much discount can I give a customer without asking my manager? | search_sales_policy | - | | | | | | |
| 9 | staff | Do we sell anything for keeping food cold? | find_products | - | | | | | | |
| 10 | staff | What's in my draft order right now? | view_draft | - | | | | | | |
| 11 | manager | What columns does the orders table in our sales database have? | describe_schema | - | | | | | | |
| 12 | manager | Show me how the old flat spreadsheet miscounts our customers compared with the proper database. | compare_designs | - | | | | | | |
| 13 | manager | Who is on my team, and what role does each person have? | list_company_members | - | | | | | | |
| 14 | staff | Which companies am I a member of in Stockroom? | list_my_companies | - | | | | | | |
| 15 | manager | What currency and fiscal year is our company set up with? | get_company_settings | - | | | | | | |
| 16 | staff | Did my CSV order import finish? How many rows failed? | get_import_status | - | | | | | | |
| 17 | manager | What's new since this morning? Any new orders come in? | list_recent_events (ok: list_orders) | - | | | | | | |
| 18 | manager | Is the sales report I started earlier finished yet? | get_report_status | - | | | | | | |
| 19 | staff | I need to place an order for a customer. Can you open the order form? | open_order_form | order-form | | | | | | |
| 20 | staff | Add 10 units of product 3 to my draft order for customer 5. | add_to_draft | - | | | | | | |
| 21 | staff | My draft is ready, please submit it. | submit_draft | - | | | | | | |
| 22 | staff | Throw away my draft order, I'm starting over. | clear_draft | - | | | | | | |
| 23 | staff | Place this order now for customer 2: 5 of product 1 and 2 of product 4. It's confirmed. | create_order (ok: open_order_form) | - | | | | | | |
| 24 | manager | Prepare a sales report for the 12 months up to November 2026. | generate_sales_report | task-status | | | | | | |
| 25 | manager | Generate a sales report for the last 24 months and show me its progress while it runs. | generate_sales_report | task-status | | | | | | |
| 26 | manager | I've checked report 4601adb6-1c2d-4e5f-8a9b-0c1d2e3f4a5b, approve it. | approve_report | - | | | | | | |
| 27 | manager | Invite sara@example.com to our company as a member. | invite_member | - | | | | | | |
| 28 | manager | Remove uzair@gmail.com from our company, he has left. | remove_member | - | | | | | | |
| 29 | manager | We now invoice in Pakistani rupees. Change our currency to PKR. | update_company_settings | - | | | | | | |
| 30 | manager | Set our monthly revenue target in the sales playbook to $40,000. | update_company_playbook | - | | | | | | |
| 31 | manager | How did we do last quarter? | show_dashboard | dashboard | | | | | | |
| 32 | staff | Show me my pending imports and my draft order. | show_dashboard | dashboard | | | | | | |

## Totals

| Client | First try | Final |
| --- | --- | --- |
| claude.ai / Claude Desktop | __ / 32 | __ / 32 |
| ChatGPT | __ / 32 | __ / 32 |

## Misses and the description changes they led to

| # | Client | What it did instead | Change made | Result after |
| --- | --- | --- | --- | --- |
