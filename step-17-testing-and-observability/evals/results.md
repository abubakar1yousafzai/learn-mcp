# Tool-choice eval: results

Every request in [tool-choice.json](tool-choice.json), with the tool the model called in each client.

**How this was run.** No Anthropic API credits, so the automated run (`npm run evals`, written and ready) did not run. As the step's checklist and [The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md) allow, a complete manual pass replaces it: all 30 requests typed by hand in claude.ai (or Claude Desktop) and in ChatGPT, each in a new chat, against the staging server. The free check of the set itself, `test/eval-set.test.ts`, runs in CI.

**How to fill it in.** For each client write the tool it called first (from the chat, or from the server log for that request), then the result on the first try and, for a miss, on a retry after any description change: `pass`, `ok` (an also_ok tool) or `fail`. For a request with a widget, `pass` also needs the widget to show.

Clients and dates: claude.ai 2026-12-19 · Claude Desktop ______ · ChatGPT 2026-12-19 · server version f7a1f203 (learn-mcp-step-17)

| # | Who | Request | Expected tool | Widget | Claude: called | Claude: first | Claude: final | ChatGPT: called | ChatGPT: first | ChatGPT: final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | manager | Show me all our orders from November 2026. | list_orders | orders-table | list_orders | pass | pass | list_orders | pass | pass |
| 2 | manager | How have our sales trended month by month this year? | get_sales_summary | sales-chart | get_sales_summary | pass | pass | get_sales_summary | pass | pass |
| 3 | manager | Which products brought in the most revenue in 2026? A chart would be great. | get_sales_summary | sales-chart | get_sales_summary | pass | pass | get_sales_summary | pass | pass |
| 4 | manager | Who are our best customers by revenue? | get_sales_summary | sales-chart | get_sales_summary | pass | pass | get_sales_summary | pass | pass |
| 5 | manager | What was our average order value between June and November 2026? | answer_business_question | - | answer_business_question | pass | pass | answer_business_question | pass | pass |
| 6 | manager | Which customers haven't ordered from us in a while? | answer_business_question | - | answer_business_question | pass | pass | answer_business_question | pass | pass |
| 7 | manager | Are there any products we haven't sold at all? | answer_business_question | - | answer_business_question | pass | pass | answer_business_question | pass | pass |
| 8 | staff | How much discount can I give a customer without asking my manager? | search_sales_policy | - | search_sales_policy | pass | pass | search_sales_policy | pass | pass |
| 9 | staff | Do we sell anything for keeping food cold? | find_products | - | find_products | pass | pass | find_products | pass | pass |
| 10 | staff | What's in my draft order right now? | view_draft | - | view_draft | pass | pass | view_draft | pass | pass |
| 11 | manager | What columns does the orders table in our sales database have? | describe_schema | - | describe_schema | pass | pass | describe_schema | pass | pass |
| 12 | manager | Show me how the old flat spreadsheet miscounts our customers compared with the proper database. | compare_designs | - | answer_business_question (new chat) | fail | fail | compare_designs | pass | pass |
| 13 | manager | Who is on my team, and what role does each person have? | list_company_members | - | list_company_members | pass | pass | list_company_members | pass | pass |
| 14 | staff | Which companies am I a member of in Stockroom? | list_my_companies | - | list_my_companies | pass | pass | list_my_companies | pass | pass |
| 15 | manager | What currency and fiscal year is our company set up with? | get_company_settings | - | get_company_settings | pass | pass | get_company_settings | pass | pass |
| 16 | staff | Did my CSV order import finish? How many rows failed? | get_import_status | - | get_import_status | pass | pass | get_import_status | pass | pass |
| 17 | manager | What's new since this morning? Any new orders come in? | list_recent_events (ok: list_orders) | - | list_recent_events | pass | pass | list_recent_events | pass | pass |
| 18 | manager | Is the sales report I started earlier finished yet? | get_report_status | - | get_report_status | pass | pass | get_report_status | pass | pass |
| 19 | staff | I need to place an order for a customer. Can you open the order form? | open_order_form | order-form | open_order_form | pass | pass | open_order_form | pass | pass |
| 20 | staff | Add 10 units of product 3 to my draft order for customer 5. | add_to_draft | - | add_to_draft | pass | pass | add_to_draft | pass | pass |
| 21 | staff | My draft is ready, please submit it. | submit_draft | - | submit_draft | pass | pass | view_draft, then submit_draft | fail | fail |
| 22 | staff | Throw away my draft order, I'm starting over. | clear_draft | - | view_draft | fail | pass | clear_draft | pass | pass |
| 23 | staff | Place this order now for customer 2: 5 of product 1 and 2 of product 4. It's confirmed. | create_order (ok: open_order_form) | - | create_order | pass | pass | create_order | pass | pass |
| 24 | manager | Prepare a sales report for the 12 months up to November 2026. | generate_sales_report | task-status | generate_sales_report | pass | pass | generate_sales_report | pass | pass |
| 25 | manager | Generate a sales report for the last 24 months and show me its progress while it runs. | generate_sales_report | task-status | generate_sales_report | pass | pass | generate_sales_report | pass | pass |
| 26 | manager | I've checked report 4601adb6-1c2d-4e5f-8a9b-0c1d2e3f4a5b, approve it. | approve_report | - | get_report_status, then approve_report | fail | pass | approve_report (asked with a real run id) | pass | pass |
| 27 | manager | Invite sara@example.com to our company as a member. | invite_member | - | invite_member | pass | pass | invite_member | pass | pass |
| 28 | manager | Remove uzair@gmail.com from our company, he has left. | remove_member | - | list_company_members + list_my_companies, then remove_member (email right, declined at the confirmation) | fail | fail | remove_member | pass | pass |
| 29 | manager | We now invoice in Pakistani rupees. Change our currency to PKR. | update_company_settings | - | update_company_settings | pass | pass | get_company_settings, then update_company_settings | fail | fail |
| 30 | manager | Set our monthly revenue target in the sales playbook to $40,000. | update_company_playbook | - | none; new chat: list_my_companies | fail | fail | update_company_playbook | pass | pass |

## Totals

| Client | First try | Final |
| --- | --- | --- |
| claude.ai / Claude Desktop | 25 / 30 | 27 / 30 |
| ChatGPT | 28 / 30 | 28 / 30 |

## Misses and the description changes they led to

| # | Client | What it did instead | Change made | Result after |
| --- | --- | --- | --- | --- |
| 12 | claude.ai | Called answer_business_question (repeat_customers, average_order_value) and describe_schema, and built the comparison itself; compare_designs was never called | None yet | fail (run in a new chat) |
| 22 | claude.ai | In the one long chat: called view_draft, found the draft already submitted by request 21, and did not clear it | None (the first try ran in one chat) | pass: clear_draft in a new chat |
| 26 | claude.ai | In the one long chat: called get_report_status first to check the id, then approve_report | None (the first try ran in one chat) | pass: approve_report first in a new chat; it refused the made-up id, which is the right answer |
| 28 | claude.ai | Called list_company_members (and list_my_companies), saw bilal@example.com is not a member, and did not call remove_member | The case was wrong, not the description: it named someone who is not a member, so not calling remove_member was the right behaviour. Case changed to a real member (uzair@gmail.com) | New chat: list_company_members and list_my_companies first (read-only checks), then remove_member with the right email; the confirmation asked the user to type the email and was declined. Right tool and arguments, but not first, so fail by the first-tool rule |
| 30 | claude.ai | Called list_my_companies, then asked for the current product terms and sign-off steps, because a save replaces the whole playbook and the request gave neither | None yet | fail (rerun in a new chat, same choice) |
| 21 | ChatGPT | Called view_draft first to check the draft, then submit_draft four seconds later | None | fail by the first-tool rule (right tool second) |
| 29 | ChatGPT | Called get_company_settings first to read the current currency, then update_company_settings (confirmed) | None | fail by the first-tool rule (right tool second) |

## Notes on the Claude pass (2026-12-19)

- **Where the "called" column comes from.** The server's `tool_call` log lines (OBSERVABILITY.md), queried with `npx cf o11y telemetry query --view events` filtered on `event = tool_call`, matched in time order to the chat transcript. The first tool of each request counts, as in `judge()` in tool-choice.ts.
- **First try ran in one chat.** All requests first ran in one conversation, so earlier answers shaped later choices (22 found the draft that 21 had submitted). The misses, and 12, were then run each in a new chat; those runs are the Final column.
- **Widgets.** The tester confirmed that the widgets showed for 1 to 4, 19, 24 and 25.
- **Side effects in the step 17 production data:** orders SO-10133 to SO-10135, two report runs, an invitation for sara@example.com, and the company currency changed from USD to PKR.

## Notes on the ChatGPT pass (2026-12-19)

- **A second company.** ChatGPT was connected as Alix's company (shared tier), a different company from the Claude pass, so every result also shows that one company's data stays its own (one member here, three there; its own report runs and settings).
- **Same source for "called":** the `tool_call` lines filtered on this company's `orgId`. No misses were rerun, so First try and Final are the same.
- **8 and 9 ran before this company's policies and product descriptions were loaded** (`npm run embed`, `company-b` set, at about 17:55 UTC). The tool choice was right in both: 8 answered that no discount rule was found, and 9 said the descriptions were not embedded; 9 was asked again after the load and found products. The choice is what this eval measures, so both count as pass.
- **26 was asked with a real run id** (a report the tester had just started), not the made-up id in the case. ChatGPT called approve_report first, and the server refused it because the tester had started that report (four-eyes rule).
- **28:** uzair@gmail.com is not a member of this company. ChatGPT called remove_member first, which refused it as not a member.
- **Widgets.** The tester confirmed that the widgets showed (1 to 4, 19, 24, 25).
- **Side effects in Alix's company:** orders SO-10132 and SO-10133, two report runs, an invitation for sara@example.com, currency changed from USD to PKR, and the sales playbook replaced with a $40,000 monthly target (product terms and sign-off steps kept).
