# Verification: Stockroom Inventory (step 21), 2026-12-28, commit 2b9bc49 plus uncommitted instruction 7 work

DRAFT. Written by Claude for me to read. I read the mismatches on 2026-12-28 and asked for all five to be fixed; the fixes are below, not yet rerun on staging.

The four levels follow [Agentic Application Verification](../docs/agentic-app-verification.md). Everything ran against **staging** (`learn-mcp-step-21-staging`, version `db7f0aed`), Neon branch `step-21-staging`, with test users and test companies only.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck` (server, tests, widgets), `npm run check:architecture` (11 rules), production and staging builds | pass | Run locally on 2026-12-27; CI job `architecture` in `.github/workflows/step-21-tests.yml` |
| 2. Automated tests | Full suite on 2026-12-28, after the M1 to M5 fixes: 36 files, 380 of 380, including the cross-tenant suite (`test/tenancy/`), the approval Workflow and the retrieval question set | pass | `npm test` run locally; CI job `test` once pushed |
| 2b. Screen-choice eval | 25 prompts from staff and a manager, by hand | claude.ai 21 of 25 (pass or also_ok); ChatGPT 5 of 6 manager cases run; Claude Desktop not run | NOTES.md, Evaluation results |
| 3. Browser | Claude in Chrome driving claude.ai, as company A's manager (cases 1 to 7) and company B's manager (case 8). I signed in; the agent typed no password | 8 of 8 widgets showed the right figures; 2 layout findings | `verification/browser/*` |
| 4. Domain | 8 oracle cases from the client's acceptance tests, answers worked out by me from the client's tables; money exact to the cent | 7 of 8 over MCP, 8 of 8 in what the person saw | `verification/oracle.md`, `verification/oracle-workbook.xlsx` |

**Why Claude in Chrome for level 3:** claude.ai is the client's main client, and Claude in Chrome drives it with my own sign-in, so the widgets are checked in the host they will really run in, not in a test host.

## Mismatches (for me to read before any change)

| # | Found at | What happened | Expected | Possible fix (not made) |
| --- | --- | --- | --- | --- |
| M1 (fixed) | Level 4, case 7; eval case 4 | `find_products` "umbrellas" returned Paper napkins (similarity 0.524) with `abstained: false`; "keep food cold" also returned gloves, napkins and cartons | Abstain when nothing matches; return only related products | Raise the meaning threshold a little above 0.5, and add "umbrellas" to the search question set in CI first so the change is measured |
| M2 (fixed) | Eval case 10 (claude.ai) | "Order more ice packs from ColdChain" made a purchase order straight away (PO-5) with a quantity the model chose itself (100) | Open the reorder form, or ask how many | Make the `create_purchase_order` description say to ask for a quantity the user didn't give and to prefer the form for "order more" |
| M3 (fixed) | Eval cases 9 to 12 (claude.ai) | With no currency saved, the model wrote "$600" and "$95" in its own text; the widgets correctly said "plain numbers" | No currency sign until one is saved | Say in the text results, not only the widgets, that no currency is saved |
| M4 (fixed) | Level 3, case 1 | claude.ai showed the dashboard collapsed under the tool call; the model said "the dashboard is open above" | The person sees the dashboard without a click | Probably the host's choice, not the server's; check in Claude Desktop before changing anything |
| M5 (fixed) | Level 3, case 4 | The dashboard's three side-by-side panels cut off the On hand column ("30 / 5"); it scrolls sideways | All columns readable at claude.ai's chat width | Stack the panels, or drop a column, below a width |

Not mismatches, but noted: eval cases 6, 8 and 13 used wording that doesn't fit the sample data (napkins are packs, lids are boxes, there are no paper bags); the model asked or said so instead of guessing, which is right.

## What failed and what I changed

| # | Change | Test |
| --- | --- | --- |
| M1 | Products and rules now have their own bge-m3 threshold. `npm run eval:threshold` (`scripts/measure-threshold.ts`) embeds the sample data and the question set with the real model: rules keep 0.5 (right answers from 0.572, off-topic up to 0.392); products move to 0.57 (right answers from 0.612, off-topic up to 0.524, the umbrellas case). At 0.57, "keep food cold during deliveries" keeps BAG-INS and ICE-PK and drops napkins and cartons | `test/inventory-logic.test.ts`, search thresholds: each threshold sits between the measured values |
| M2 | `create_purchase_order`'s description: call it only with quantities the user gave or agreed to; "order more X" goes to `open_reorder_form` or a question; never choose a quantity | `test/stateless.test.ts`, screen descriptions |
| M3 | `show_inventory_dashboard`, `get_purchase_order` and `list_purchase_orders` end their text with `currencyNote`: the currency, or "no currency is saved yet ... write them without a currency sign or name" | `test/inventory-logic.test.ts`, currencyNote; `test/two-users.test.ts`, the dashboard and late list |
| M4 | The dashboard's text tells the model to give the figures in its reply too, not only point at the dashboard. The collapsing itself is claude.ai's choice and the server can't change it | `test/two-users.test.ts`, the dashboard |
| M5 | The dashboard's three lists need at least 320px each, so at chat width they stack instead of cutting off columns | Layout: to be checked again in the browser on staging |

Affected tests after the fixes (2026-12-28): `inventory-logic`, `stateless`, `two-users`, `retrieval-eval`, `widget-build`, 5 files, 54 of 54. Staging redeployed as version `09c2930a`.

Rechecked on staging over MCP, as company B's manager: `find_products` "umbrellas" and "coffee cups" now abstain (M1 fixed); "something to keep crews dry in the rain" still finds PONCHO first.

Rechecked in the browser on staging (Claude in Chrome, claude.ai, company B's manager):

- "How is the stockroom doing?": the lists sit two to a row and every column shows ("4 / 6", "Total 228.00") (M5 fixed); the reply gave the figures itself (M4); no currency sign, and it said no currency is set (M3 fixed). `browser/recheck-dashboard.jpg`
- "Order more helmets from SafeWork.": opened the reorder form with HLM-01 at its reorder quantity and said nothing is ordered until Submit; no order was made (M2 fixed). The form was shown collapsed under the tool call, as the dashboard was before: the host's choice (M4). `browser/recheck-order-more.jpg`

## What this does not prove

- **Claude Desktop** was not run, and **ChatGPT** ran only the manager cases (as company B), to save time and the Neon compute quota.
- **Logged noise in the test run:** the run prints uncaught `Engine was never started`, `instance.not_found` and `WorkflowTimeoutError` lines from Workflow instances the test runtime tears down, and `This user state belongs to someone else` from a test that checks that refusal. None failed a test, but they make real errors harder to spot.
- **One chat per case:** the eval grouped several cases in one chat, so cases were less independent than the eval set assumes.
- **Staff in the browser:** cases 4, 5 and 7 were asked as a manager, not staff; the tools are the same for both roles, but the staff path in the browser was only covered by the eval.
- **The approval Workflow at real time scales:** its waits (7 days, every `po_reminder_days`) are covered by tests that fast-forward them, not by waiting days on staging.
- **Real volumes:** one company of 8 products and one of 7. Nothing here measures speed or behaviour with thousands of products or many companies at once.
- **SSO** with a real identity provider was not run on staging.
- **Production:** nothing here ran against production; this is staging evidence for a release.
