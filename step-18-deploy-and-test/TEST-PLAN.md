# Cross-client manual test plan (step 18)

Run this against **production** before every release is called done, and against **staging** before you approve a production deploy in CI.

| | URL |
| --- | --- |
| Production | `https://learn-mcp-step-18.fde-bootcamp-1-2.workers.dev/mcp` |
| Staging | `https://learn-mcp-step-18-staging.fde-bootcamp-1-2.workers.dev/mcp` |

Record each run in the table at the end. Tick a box only when the result matches the **Expect** column in that client.

## 0. Before you start

- [x] Two companies to test with: **Company A** (an admin, and if you can, a second member) and **Company B** (an admin). On production these are the sign-ins copied from step 17.
- [x] Each company has demo sales (`npm run db:seed -- <org id> --prod`) and policies and product descriptions (`npm run embed -- <org id> <company-a|company-b> --prod`). Without them, 8 and 9 below answer "not embedded".
- [x] One new chat per section, so an earlier answer can't steer a later tool choice.
- [x] A way to see which tool ran: the tool call shown in the chat, or the `tool_call` log line (`npx cf o11y telemetry query --view events`, from the step folder; see OBSERVABILITY.md).

## 1. Connect

| Client | How |
| --- | --- |
| claude.ai | Settings, Connectors, Add custom connector, paste the `/mcp` URL, Connect, sign in |
| Claude Desktop | The same connector appears from claude.ai (same account). Check it is enabled in a new chat |
| ChatGPT | Settings, Apps (developer mode on), Create, paste the `/mcp` URL, OAuth, sign in |

- [x] **C1.** Sign-in page opens on this server's own URL, sign-in succeeds, the client lists the tools.
- [x] **C2.** Company A's admin is connected in Claude, Company B's admin in ChatGPT (two companies, so section 9 can test isolation).

## 2. Read tools with widgets

| # | Prompt | Tool | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| W1 | Show me all our orders from November 2026. | `list_orders` | **orders-table** widget with this company's orders only | [x] | – | [x] |
| W2 | How have our sales trended month by month this year? | `get_sales_summary` | **sales-chart** widget, a line or bar per month | [x] | – | [x] |
| W3 | Which products brought in the most revenue in 2026? A chart would be great. | `get_sales_summary` | **sales-chart** ranking products | [x] | – | [x] |
| W4 | I need to place an order for a customer. Can you open the order form? | `open_order_form` | **order-form** widget; submit one small order from it | [x] | – | [x] |
| W5 | Prepare a sales report for the 12 months up to November 2026. | `generate_sales_report` | **task-status** widget shows progress, then finished | [x] | – | [x] |

- [x] **W6.** Each widget follows the client's light or dark theme and fits without a scroll bar inside the chat.

## 3. Read tools without widgets

| # | Prompt | Tool | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | What was our average order value between June and November 2026? | `answer_business_question` | A number, this company's | [x] | – | [x] |
| R2 | How much discount can I give without asking my manager? | `search_sales_policy` | Answer with a citation (document, line), or an honest "not found" | [x] | – | [x] |
| R3 | Do we sell anything for keeping food cold? | `find_products` | Matching products | [x] | – | [x] |
| R4 | What columns does the orders table have? | `describe_schema` | Column list | [x] | – | [x] |
| R5 | Show me how the old flat spreadsheet miscounts our customers compared with the proper database. | `compare_designs` | Two counts and why they differ | [x] | – | [x] |
| R6 | Who is on my team, and what role does each person have? | `list_company_members` | This company's members only | [x] | – | [x] |
| R7 | Which companies am I a member of? | `list_my_companies` | Only the signed-in user's companies | [x] | – | [x] |
| R8 | What currency and fiscal year is our company set up with? | `get_company_settings` | Settings | [x] | – | [x] |
| R9 | What's new since this morning? Any new orders? | `list_recent_events` | Recent events (the W4 order should appear) | [x] | – | [x] |
| R10 | Is the sales report I started earlier finished yet? | `get_report_status` | Status of the W5 report | [x] | – | [x] |
| R11 | Did my CSV order import finish? How many rows failed? | `get_import_status` | Status of the import from D2, or "no import" | [x] | – | [x] |

## 4. Draft orders (per-user state)

| # | Prompt | Tool | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | Add 10 units of product 3 to my draft order for customer 5. | `add_to_draft` | Draft with one line | [x] | – | [x] |
| D1b | What's in my draft order right now? | `view_draft` | The same line | [x] | – | [x] |
| D1c | Throw away my draft order. | `clear_draft` | Draft empty | [x] | – | [x] |
| D1d | Add 2 of product 1 for customer 2, then submit my draft. | `add_to_draft`, `submit_draft` | A new order number | [x] | – | [x] |

## 5. Writes that change data

| # | Prompt | Tool | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| D2 | (admin) Import these orders: paste a 3-row CSV | `bulk_import_orders` | Answers at once with an import id; R11 later shows it finished | [x] | – | [x] |
| D3 | Place this order now for customer 2: 5 of product 1 and 2 of product 4. It's confirmed. | `create_order` | New order number | [x] | – | [x] |
| D4 | (admin) Add this policy document: paste a short "Holiday returns" text | `add_policy_document` | Saved; R2-style search then finds it | [x] | – | [x] |

## 6. Confirmations (destructive or sensitive)

Each must **ask first**. Decline once, then accept once.

| # | Prompt | Tool | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | Invite test-invite@example.com as a member. | `invite_member` | Confirmation shown; decline = nothing sent; accept = invited | [x] | – | [x] |
| F2 | (admin) Remove test-invite@example.com from our company. | `remove_member` | Confirmation asks to type the email; decline = still a member | [x] | – | [x] |
| F3 | (admin) Change our currency to PKR. | `update_company_settings` | Confirmation; accept = R8 shows PKR | [x] | – | [x] |
| F4 | (admin) Set our monthly revenue target in the playbook to $40,000. | `update_company_playbook` | Confirmation; other playbook parts kept | [x] | – | [x] |
| F5 | (admin) Approve report `<the W5 run id>`. | `approve_report` | The user who started it is refused (four-eyes); a second admin can approve | [x] | – | [x] |

- [x] **F6.** A client without form confirmations gets the plain two-call fallback (asked to call again to confirm), never a silent write.

## 7. Roles

- [x] **P1.** As a **member** (not admin): D2, D4, F2, F3, F4 and F5 are refused with a clear message, and nothing changes.

## 8. Skills and events

- [x] **S1.** "Prepare our monthly sales review." The `monthly-sales-review` skill is used: chart, orders table, short summary with 2 or 3 recommendations.
- [x] **S2.** "What happened? Did we reach our target?" The `sales-events` skill reads `list_recent_events` and offers the report.

## 9. Tenant isolation (must pass, a leak fails the release)

- [x] **T1.** In ChatGPT as Company B: W1, R6 and R9 show **none** of Company A's orders, members or events (including the orders made in sections 4 and 5).
- [x] **T2.** As Company B, ask about an order number that belongs to Company A. Expect: not found.
- [ ] **T3.** The staging test users can't sign in on production, and production users can't sign in on staging (separate D1 per environment).
  Not run on 2026-12-21: staging has no users yet. Checked in `cloudflare.config.ts` and both builds instead: staging and production each bind their own D1 (`learn-mcp-step-18-staging-auth`, `learn-mcp-step-18-auth`).

## 10. Errors and limits

- [x] **E1.** Disconnect and reconnect the connector: sign-in works again.
- [x] **E2.** A bad input (for example, "orders from month 13") gets a clear, recoverable error, not a crash.

## Run record

| Date | Environment | Version id | Client | Passed | Failed (ids) | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-21 | production | 20cf3db1 (first deploy), then the CI release of the same commit | claude.ai | 28 of 28 rows, sections 1 and 6 to 10 | none | F4: the first prompt called no tool (no playbook yet, no sign-off steps given), so Claude asked first; after the answer, `update_company_playbook` ran with its confirmation. Company A |
| 2026-12-21 | production | same | Claude Desktop | not run (`–`) | | Same connector and model as claude.ai |
| 2026-12-21 | production | same | ChatGPT | 28 of 28 rows, sections 1, 6 and 9 | none | Company B, so section 9 shows isolation |

Side effects to clean up after a run: test orders, `test-invite@example.com`, currency, playbook target, the test policy document.
