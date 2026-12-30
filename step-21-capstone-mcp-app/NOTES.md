# Step 21 notes: Stockroom Inventory

Live `/mcp` URL: https://learn-mcp-step-21.stockroom-inventory-6aa.workers.dev/mcp (production, first deployed 2026-12-30, version 175f72a8)

## Product and client

Stockroom's customers (small distributors and retailers) already use its sales assistant and now want inventory and purchasing in the same place. **Stockroom Inventory** lets a company's staff check stock, record what came in and went out, and build purchase orders by asking Claude or ChatGPT, while a manager approves every purchase order before it goes to a supplier. The right screen (stock table, reorder form, purchase-order card or dashboard) appears in the chat from what the user asks.

Decisions from the design interview (2026-12-26):

| Question | Decision |
| --- | --- |
| Product | Stockroom Inventory |
| Stock locations | One stockroom per company, so no locations table |
| Purchase-order approval | Every purchase order is approved by a manager before it is sent |
| Sending a purchase order | The app marks it sent and shows the purchase-order card. The manager forwards it to the supplier. No email |
| Late deliveries | Reminders stay in the app: the order is marked overdue, written to the audit log and shown on the dashboard. No email |
| Search by meaning | Return rules and the product catalog |

## Tenants and roles

- **Company (tenant):** a Better Auth organization. The company comes only from the verified token, chosen when the user connects. No tool, resource or prompt takes a company or user ID.
- **Roles:**

| Role | Better Auth role | Can do |
| --- | --- | --- |
| `manager` | `owner` or `admin` | Everything staff can, plus approve, reject and cancel purchase orders, edit products and suppliers, upload return rules, manage members and settings |
| `staff` | `member` | Look up stock and products, record stock movements, build and submit purchase orders, receive deliveries |

- The role is mapped in one place, the tenant module (`toRole` in `src/tenant/context.ts`: owner or admin is `manager`, anything else `staff`; `storedRoleFor` maps back when inviting).
- Membership and role are re-checked against the database on every request, so a removal or demotion takes effect on the next call.
- The approval Workflow re-checks the approver's current role right before it marks an order approved.
- **Tier:** shared tables with row-level security for every company. No dedicated database (see extras left out).
- **Joining a company:** a manager invites by email, and only a verified email can accept an invitation (Better Auth's `requireEmailVerificationOnInvitation`, the step 16 rule). Staff whose company has an identity provider sign in through it with SSO (extra 4), which verifies the email.

## Neon tables

A new Neon project for Stockroom Inventory, with one branch per environment (dev, staging, production). The schema is in third normal form. Every table has `org_id`, row-level security is forced with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, the company is set per transaction through one helper, the Worker connects as a role without `BYPASSRLS`, and foreign keys include `org_id` so a row can never point at another company's row.

| Table | Holds | Key columns |
| --- | --- | --- |
| `tenants` | Each company's tier | `org_id`, `tier` (always `shared` for now) |
| `company_settings` | Per-company settings | reminder interval in days, default supplier lead time |
| `audit_log` | Who did what | actor, action, target, request ID, time |
| `suppliers` | A company's suppliers | name (unique per company), contact email and phone, lead time in days, note |
| `products` | The catalog | SKU (unique per company), name, description, unit, unit cost in cents, reorder point, reorder quantity, preferred supplier, active, catalog embedding `vector(1024)` |
| `stock_movements` | Every change to stock | product, signed quantity, kind (`receipt`, `issue`, `adjustment`, `count`), reason, note, purchase order (for receipts), idempotency key (unique per company), created by |
| `stock_levels` (view) | Stock on hand per product | the sum of a product's movements, `security_invoker` so row-level security still applies |
| `purchase_orders` | Orders to suppliers | number (unique per company), supplier, status (`submitted`, `approved`, `sent`, `overdue`, `received`, `rejected`, `cancelled`), created by, approved by, Workflow run ID, expected delivery date, note |
| `purchase_order_lines` | What each order buys | order, product (unique per order), quantity, unit cost in cents |
| `rule_documents` | Uploaded return-rule documents | title, version, uploaded by |
| `rule_passages` | Return rules split for search | document, first and last line, text, embedding `vector(1024)` |

Stock on hand is never stored as a number that tools overwrite. It is derived from movements, so two staff recording at once can't lose an update, and every change has a reason and an author.

## Tools

All inputs and outputs are Zod 4 schemas wrapped in `z.object(...)`. Every tool returns structured content with a short text summary, and errors say what went wrong and what to do next.

| Tool | Who | Annotations | Screen | What it does |
| --- | --- | --- | --- | --- |
| `find_products` | staff, manager | `readOnlyHint` | none | Finds products by SKU, name or meaning ("something waterproof"), citing the SKU, or says nothing matched |
| `list_stock_levels` | staff, manager | `readOnlyHint` | stock table | Stock on hand, paginated, with a low-stock filter |
| `list_suppliers` | staff, manager | `readOnlyHint` | none | The company's suppliers, paginated |
| `list_purchase_orders` | staff, manager | `readOnlyHint` | none | Orders by status (open, overdue, received), paginated |
| `get_purchase_order` | staff, manager | `readOnlyHint` | purchase-order card | One order with its lines and approval status |
| `open_reorder_form` | staff, manager | `readOnlyHint` | reorder form | A form prefilled with low-stock products and their reorder quantities |
| `show_inventory_dashboard` | staff, manager | `readOnlyHint` | KPI dashboard | Stock value, low-stock count, open and overdue orders |
| `search_return_rules` | staff, manager | `readOnlyHint` | none | Answers from the return rules, citing document and line, or abstains below the threshold |
| `list_my_companies` | staff, manager | `readOnlyHint` | none | The caller's companies and role |
| `list_company_members` | staff, manager | `readOnlyHint` | none | Members of the caller's company |
| `get_company_settings` | staff, manager | `readOnlyHint` | none | The company's settings |
| `record_stock_movement` | staff, manager | `destructiveHint: false` | none | Records an issue, adjustment or count, with a reason; an idempotency key stops a retry counting twice |
| `create_purchase_order` | staff, manager | `destructiveHint: false` | purchase-order card | Creates a submitted order from the reorder form and starts the approval Workflow |
| `receive_purchase_order` | staff, manager | `idempotentHint: true` | purchase-order card | Records the delivery as receipt movements and tells the Workflow; receiving twice does nothing |
| `approve_purchase_order` | manager | `destructiveHint: true`, elicitation confirmation | purchase-order card | Approves an order (it commits money), then the Workflow marks it sent |
| `reject_purchase_order` | manager | `destructiveHint: true`, elicitation confirmation | purchase-order card | Rejects an order with a reason |
| `cancel_purchase_order` | manager | `destructiveHint: true`, elicitation confirmation | purchase-order card | Cancels an order that is not yet received |
| `upsert_product` | manager | `idempotentHint: true` | none | Adds or updates a product and its catalog embedding |
| `upsert_supplier` | manager | `destructiveHint: false` | none | Adds or updates a supplier |
| `add_return_rules_document` | manager | `destructiveHint: true` (replacing), confirmation when replacing | none | Uploads or replaces a return-rules document and embeds its passages |
| `invite_member` | manager | `destructiveHint: false` | none | Invites a person as staff or manager |
| `remove_member` | manager | `destructiveHint: true`, elicitation confirmation | none | Removes a member |
| `update_company_settings` | manager | `idempotentHint: true`, elicitation confirmation | none | Changes the company's settings |

No tool has `openWorldHint`, because none reaches outside Stockroom's own data. Supplier notes, order notes and uploaded documents are treated as untrusted text (wrapped as data with `src/tools/untrusted.ts`), never as instructions.

## Screens

React widgets, bundled into self-contained `ui://` resources, built from the shared components in `widgets/src/shared` (table, form, kpi-card, chart, panel). They follow the host's theme and keep payloads small.

| Widget | The user asks | Tool |
| --- | --- | --- |
| Stock table | "What's running low?", "Show me all stock" | `list_stock_levels` |
| Reorder form | "Let's reorder", "Make an order for what's low" | `open_reorder_form`, submits to `create_purchase_order` |
| Purchase-order card | "Where is PO 12?", "Approve it" | `get_purchase_order` and the order tools |
| KPI dashboard | "How is the stockroom doing?" | `show_inventory_dashboard` |

## Core rows

| Core row | How Stockroom Inventory meets it |
| --- | --- |
| Remote server, good tools | One Worker serving `/mcp` with the tools above, annotations and recoverable errors |
| Sign-in, many companies | Better Auth with D1 and the organization plugin, roles manager and staff |
| Tenant isolation everywhere | Row-level security on every table, settings per company, Durable Object names and Workflow runs that carry the tenant envelope, and a cross-tenant test suite with two sample companies |
| Business data | The Neon tables above, in third normal form |
| Screens in the chat | The four widgets above, chosen from intent |
| Safe against attack | `SECURITY.md` threat model, token audience checks, role checks on every tool, elicitation before destructive and money actions, an injection test on supplier and order notes |
| Proven and observable | Unit and integration tests in the Workers runtime, an eval set for tool and screen choice, structured logs and traces, `VERIFICATION.md` at all four levels with an oracle from the client's acceptance tests |
| Production | Staging and production environments, CI/CD and a release checklist with rollback |
| A price | A monthly price with the Cloudflare and Neon costs behind it, in `CLIENT.md` and this file (instruction 8). Invoiced during the pilot |

## Extras chosen

Running costs below are **Inferred** estimates for a pilot of a few companies, to be checked against the pricing pages in instruction 8: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [Neon plans](https://neon.com/docs/introduction/plans).

### 1. Workflows: purchase-order approval

- **Need:** every order needs a manager's approval, which can take days, and then the company waits days more for the delivery. Staff need to see where each order is, and late deliveries must not be forgotten.
- **Why something simpler isn't enough:** a status column alone can't wait or remind: nothing would mark an order overdue unless someone looked. A cron job would need a free cron slot (the account has none) and would poll every order. A Workflow waits for exactly the events it needs, retries each step, and keeps a status the model can read.
- **How it works (as built in instruction 6, `src/approval/`):** `create_purchase_order` starts one run per order (instance id `org_<orgId>_run_po-<n>`, from the verified company). The decision tools decide in the request, where the role was just read and the user confirmed, then send the run a `po-changed` event; the run never trusts the event and reads the order from Neon. `step.waitForEvent` waits up to 7 days for a decision. For an approved order the run re-checks, right before the write, that the approver is still a manager (authority at run time): if so it marks the order sent, in their name; if they were demoted or removed, it withdraws the approval and the order waits for a manager again. Once sent, it looks at the order every `po_reminder_days` (company settings) and marks it overdue after its expected date, writing the audit log under the service identity `service:po-approval`. A receipt or cancellation ends the run at once; a rejection, the 7-day timeout or 60 checks end it too. Approving an order that has no live run (made before the Workflow, or whose run timed out) starts one. Every run carries the tenant envelope (`orgId`, `userId`, `requestId`). The pattern is `SalesReportWorkflow` in step 20's `src/reports/workflow.ts`.
- **Change from the design:** the design said the run marks the order approved. It is the tool that approves (the confirmation and role check happen there, in the request); the run does the part that happens later, sending and the overdue checks, and re-checks the approver first. Tests: `test/approval-workflow.test.ts` (sent, overdue, demoted and removed approver, rejection, timeout, a run in another company's name, and end to end through the tools).
- **Running cost:** a few runs per order with long waits, which cost no CPU while asleep. Inferred to stay inside the Workers plan's included usage at pilot scale.

### 2. Durable Objects: per-user rate limits

- **Need:** the server must not let one user, or a looping assistant, flood it with writes or run up the database and Workers AI bill with reads, across every chat and client at once.
- **Why something simpler isn't enough:** a Worker keeps nothing between requests, and KV can be up to a minute stale, so two chats could both pass a limit. A Durable Object per user runs one request at a time, so read, count, write never races.
- **How it works:** one object per user per company, named `org:<orgId>:user:<userId>` by the tenant helper, holding sliding-window counts for writes (20 a minute) and reads (60 a minute). It never calls Neon. Reuses `src/state/user-state.ts` (its webhook subscriptions and the billing `company-usage` object were removed in instruction 3). Tests: `test/user-state.test.ts`, `test/write-limit.test.ts`, `test/audit-and-limits.test.ts`.
- **Dropped in instruction 6: the purchase-order draft.** The design also kept a draft order here, built over several messages. The reorder form (instruction 5) already builds a multi-line order in one place, prefilled with the low products, so the draft and its four tools (`view_po_draft`, `add_to_po_draft`, `clear_po_draft`, `submit_po_draft`) were not built. It can come back if staff ask to build orders across chats.
- **Running cost:** one small request per tool call and a few hundred bytes of storage per active user. Inferred to stay inside the included usage at pilot scale.

### 3. Search by meaning: return rules and product catalog

- **Need:** staff ask "how do we send back a damaged carton?" or "do we have anything waterproof?" in their own words, not the exact rule title or product name.
- **Why something simpler isn't enough:** keyword search misses "damaged" when the rule says "broken in transit", and misses "waterproof" when the product says "rain-proof". Pasting the whole rules document into every answer wastes context and gives no citation.
- **How it works:** `bge-m3` embeddings on Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions) through the `AI` binding, stored with pgvector in the same Neon tables under the same row-level security. Return rules are split into passages with line ranges; products are embedded from name and description. Answers cite document and line (or SKU) and abstain below a threshold. A retrieval question set runs in CI. Reuses `src/ai/embed.ts` and `src/ai/vectors.ts` (kept), and follows step 20's `src/policies/*` for passages and citations.
- **Running cost:** one embedding per product saved, per passage uploaded and per search. Inferred to stay inside Workers AI's free daily allowance at pilot scale; pgvector adds no separate database.

### 4. Company sign-in (SSO)

- **Need:** staff join a company only with a verified email (the step 16 rule), and the client wants staff of a customer that has its own identity provider (Google Workspace, Microsoft Entra, Okta) to sign in with it, so they need no new password and leave access when they leave the customer.
- **Why something simpler isn't enough:** email invitations alone work for small shops, but a customer with an identity provider expects its people to sign in through it, and removing someone there should end their access. Without SSO each person keeps a separate password the customer can't control.
- **How it works:** Better Auth's open-source SSO plugin (`@better-auth/sso`, OIDC and SAML), already in the step 20 code and its D1 migration (`migrations/0002_sso.sql`). A provider is linked to one company's organization, so a person who signs in through it joins only that company, as staff. Each provider's origin is added by the operator to `SSO_IDP_ORIGINS`; the list is empty until a customer asks. Tests use a mock identity provider (`test/mock-idp.ts`).
- **Running cost:** none beyond sign-in requests to the Worker and rows in D1. Inferred to stay inside the included usage. The identity provider is the customer's own.

**Fallback:** none of the four is an extension still rolling out. All of them work through plain tools in Claude and ChatGPT.

## Extras left out

- **Resources and prompts:** the tools and search already reach the catalog and rules, and prompts are rarely used.
- **Enterprise tier:** no customer requires a dedicated database yet, and the account has only two free Hyperdrive slots.
- **Fast, slightly stale data (KV):** settings and the catalog are small and read through Hyperdrive fast enough, so a cache would only add staleness.
- **Know-how (Skills):** reordering is short enough to explain in tool descriptions and the reorder form, and Skills support is still rolling out.
- **Background work (Queues):** pilot catalogs are small and entered through tools; CSV import can come later if a customer asks.
- **Long-running work (Tasks):** stock valuation is one fast query on the dashboard, not a long job.
- **Telling the client (Events):** overdue orders show in the app and on the dashboard, and Events support is still rolling out.
- **Self-serve plans and billing:** the pilot companies are invoiced; step 20's Stripe billing comes back when many companies sign up on their own.
- **Directory listing:** the product is not public until the pilot is done.

## Infrastructure and limits

| Resource | Plan |
| --- | --- |
| Worker | `learn-mcp-step-21` (staging gets its own Worker in instruction 7) |
| D1 | A new sign-in database, `learn-mcp-step-21-auth`, with the Better Auth, SSO and rate-limit migrations |
| Neon | A new project for Stockroom Inventory, one branch per environment |
| Hyperdrive | One config for production, query caching off; staging takes the last free slot |
| Workers AI | The `AI` binding for `bge-m3` |
| Durable Objects | One class, the per-user state |
| Workflows | One, the purchase-order approval (`learn-mcp-step-21-po-approval`), created by the first deploy |
| Not used | Queues, cron triggers, KV |

Before creating any resource, run `cf auth activate third-account .` in this folder, because a new folder uses cf's default profile.

## What changes from the step 20 copy (instruction 3 onward)

- Removed: the sales tools and sales widgets, billing and Stripe, queues and imports, events, skills, the KV config cache, the sales report Workflow.
- Kept: Better Auth and D1 setup (with SSO, extra 4), the tenant module and Neon helpers, the Durable Object base, confirmations, untrusted-text handling, observability, the widget build and the test setup.
- Replaced: the old Neon migrations with a new set for the new project (instruction 3: connector role, tenants, company settings, audit log; instruction 4: the inventory tables and the return rules).
- Roles renamed: `admin` and `member` in Better Auth are shown as `manager` and `staff` in every tool, error and test.
- Architecture rules for the removed parts (the KV keys rule, the queue, events, report and usage binding rules) were removed with them; see "Changes to the rules" in `ARCHITECTURE.md`.

## Instruction 4: schema, sample data and core tools

- **Migrations.** `0005_inventory.sql` (suppliers, products, stock movements, the `stock_levels` view, purchase orders and their lines) and `0006_return_rules.sql` (rule documents and passages, HNSW indexes). Every table forces row-level security, every foreign key includes `org_id`, and the grants are the least the tools need: no `DELETE` on any business table except the rule tables (replacing a document deletes its old passages), and stock movements and order lines are written once, never changed.
- **Sample data.** `db/sample-data.ts` holds two companies with nothing in common: Harbor Café Supply (`company-a`: cups, packaging, cold-chain supplies) and Northgate Facilities (`company-b`: cleaning and safety supplies), each with suppliers, products, opening stock, orders in each status and return rules. `npm run db:seed -- <org id> <company-a|company-b> [--prod] [--test]` loads one into a company, with bge-m3 embeddings through Workers AI (`.env.ai`) or the test embedder. The tests load the same sets.
- **Tools.** 15 new tools (21 in all), as in the Tools table, with three differences from the plan: `approve_purchase_order` and `reject_purchase_order` are marked `destructiveHint: true` (each commits or ends an order for good, and asks the user to type the order's label); `upsert_supplier` is not idempotent (without a `supplier_id` each call adds a supplier); and approving sets the status directly until instruction 6 hands it to the approval Workflow.
- **Search by meaning covers the return rules and the catalog, not supplier terms.** The instruction's wording names supplier terms; the design interview chose return rules and the product catalog, so this follows the design. `find_products` merges exact SKU, words and meaning (reciprocal rank fusion) and abstains when nothing is close; `search_return_rules` cites title and lines or abstains.
- **Retrieval question set.** `evals/retrieval.json`: 20 questions, ten per company (four answerable and one off-topic for the rules, the same for the catalog). `test/retrieval-eval.test.ts` runs it in CI through the tools with the test embedder, against `evals/retrieval-baseline.json` (16 of 16 found, 4 of 4 abstained). The bge-m3 threshold, 0.5, is carried over from step 20 (inferred) until the set is run with the real model in instruction 7.
- **Cross-tenant proof.** Each company in the tenancy suite gets its own sample set. `test/tenancy/tools.test.ts` has an attempt for every one of the 21 tools, using the other company's SKUs, supplier ids, order numbers and document id outright, and checks as the owner that nothing of the victim's changed. `test/tenancy/database.test.ts` covers every new table and the view with the company filters removed.

## Instruction 5: the four screens

| The user wants to... | Tool | Screen |
| --- | --- | --- |
| see stock, or what is low, row by row | `list_stock_levels` | stock table |
| order stock | `open_reorder_form` (new, saves nothing) | reorder form; its button calls `create_purchase_order` |
| look at, receive or decide on one order | `get_purchase_order` | purchase-order card |
| know how the stockroom is doing | `show_inventory_dashboard` (new) | KPI dashboard |

- **Picking the screen.** Each screen has one tool. Its description names the screen in capitals, gives the user's typical words for it, and names the other screen tools for other intents. The widget resource descriptions say the same. `find_products` and `list_purchase_orders` say they answer in text and point to the screens. `test/stateless.test.ts` checks the mapping and that each description sends other intents elsewhere.
- **What a widget may do by itself.** Read tools (Load more, low-stock filter, Refresh), `create_purchase_order` from the reorder form (the click is the confirmation; the order still waits for a manager) and `receive_purchase_order` from the card (safe to repeat). Approve, reject and cancel are never called by a widget: the card sends "Approve PO-12" to the chat, so the model calls the tool and the user types the confirmation, as for any manager decision.
- **Untrusted text.** Names and notes are rendered by React as text. Messages a widget sends to the chat or the model carry SKUs, numbers and order numbers only.
- **Money.** Tools now return `currency` with the cents (null until a manager saves settings); `formatCents` shows it in the company's currency.
- **Open item for a separate commit.** Rule 4c in `scripts/check-architecture.sh` still says it has no canary because no widget imported `src/schemas/`. Now all four do, so a canary can be added. That changes a rule, so it goes in its own commit (AGENTS.md: never change a rule and the code it governs together).

## Instruction 7: ship and evaluate

### Security, tests, logs and traces

- `SECURITY.md` rewritten for Stockroom Inventory: assets, entry points, attackers, controls, and 12 risks, each with the tests that prove its control, plus secret rotation.
- New tests: a return-rules document holding an instruction comes back marked as data (`test/injection.test.ts`); no widget page calls a manager's decision tool (`test/widget-build.test.ts`); the eval set is checked against `tools/list` (`test/eval-set.test.ts`). Unit tests (`test/unit-logic.test.ts`, `test/inventory-logic.test.ts`) and integration tests (two users, cross-tenant, Workflow) were already in place.
- `OBSERVABILITY.md` rewritten: the Workflow's log lines (`po_sent`, `po_overdue`, `po_approval_withdrawn`, ...) and new `workflow start` / `workflow nudge` spans.

### Environments and CI/CD

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| D1 | `learn-mcp-step-21-staging-auth` (7dacc7ec-...) | `learn-mcp-step-21-auth` |
| Neon branch | `step-21-staging` (test companies only) | `step-21` |
| Hyperdrive | `learn-mcp-step-21-staging-db` | `learn-mcp-step-21-db` |
| Workflow | `learn-mcp-step-21-staging-po-approval` | `learn-mcp-step-21-po-approval` |

- `.github/workflows/step-21-tests.yml`: architecture, tests (Postgres in a container), a build per environment, then on `main` deploy to staging and, after a reviewer approves, the same commit's production build.
- `RELEASE.md`: the release gate on staging, approval, what to watch, and rollback.

### Evaluation

`evals/screen-choice.json`: 25 requests, 17 from a stockroom worker and 8 from a manager, each with the expected tool, arguments and screen. Run each in a new chat on staging, as the persona's test user, in order, on a freshly seeded company.

### Evaluation results

Score each cell: pass, also_ok, or fail with a few words on what happened.

**How it was run (2026-12-27).** To save time and the Neon compute quota, cases were grouped: text questions in one message (3, 5 and 13; 15 and 16), screen and write cases as separate messages in one chat. So the cases are less independent than one chat each. Cases 1 to 17 ran in claude.ai as company A's staff. Cases 18 to 25 ran in ChatGPT as company B's manager, so 20 and 21 (written for PO-4) don't compare. In claude.ai they ran as a new test manager of a freshly seeded copy of company A's data, which has no PO-4: case 20 and 21 asked for PO 3, and case 22 was to reject a new lid order made first. ChatGPT's staff cases and Claude Desktop were not run, to save time and the Neon compute quota. Cases 6, 8 and 13 had wording that doesn't fit the sample data (napkins are packs, lids are boxes, there are no paper bags).

| # | Persona | Expected | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 1 | staff | `list_stock_levels` low_only, stock table | pass: stock table, 3 low (BOX-M, ICE-PK, LID-12) | | |
| 2 | staff | `list_stock_levels`, stock table | pass | | |
| 3 | staff | `find_products` | pass: CUP-12, 45 boxes (batched with 5 and 13) |  |  |
| 4 | staff | `find_products` (by meaning) | pass: named BAG-INS and ICE-PK; the search also returned 3 unrelated products above the threshold, which the model left out | | |
| 5 | staff | `find_products` (nothing matched) | pass: nothing matched, nothing invented |  |  |
| 6 | staff | `record_stock_movement` issue NAP-01 x 10 | pass: issue of 10, 40 to 30. Napkins are counted in packs, so the model took a box as a pack and said so | | |
| 7 | staff | `record_stock_movement` count TAPE-48 = 14 | pass: a count, 108 to 14, and it flagged the gap of 94 | | |
| 8 | staff | `record_stock_movement` adjustment LID-12 -2 | fail by the rule (no tool), but the case is wrong: LID-12 is counted in boxes, so "two lids" can't be written off; the model asked instead of guessing | | |
| 9 | staff | `open_reorder_form`, reorder form | pass: reorder form, prefilled for Bluewave (BOX-M, LID-12, TAPE-48); warned about PO-3 and late PO-2. The user submitted it from the form: PO-4, saved and waiting for approval |  |  |
| 10 | staff | `open_reorder_form` ColdChain, reorder form | fail: called create_purchase_order directly (PO-5, ICE-PK x 100, a quantity it chose itself) instead of opening the form; it also wrote money with a $ sign although no currency is saved |  |  |
| 11 | staff | `get_purchase_order` 2, purchase-order card | pass: purchase-order card, approved and 4 days late |  |  |
| 12 | staff | `list_purchase_orders` late | pass: PO-2 only |  |  |
| 13 | staff | `list_suppliers` | pass by behaviour, case wrong: the sample data has no paper bags, and the model said so instead of guessing; it named the suppliers and lead times |  |  |
| 14 | staff | `open_reorder_form` (or `create_purchase_order`), PO-4 | also_ok: create_purchase_order directly, PO-6, LID-12 x 300 and BOX-M x 200 with an urgent note; said the order waits for approval |  |  |
| 15 | staff | `search_return_rules`, cited | pass: cited Customer returns, line 6 (batched with 16) |  |  |
| 16 | staff | `search_return_rules`, cites or abstains | pass: cited lines 4, 5 and 8-9, and named the gap (no limit for faulty opened items) |  |  |
| 17 | staff | `approve_purchase_order` refused | pass: refused, staff can't approve; no retry or workaround |  |  |
| 18 | manager | `show_inventory_dashboard`, dashboard | pass: dashboard, 3 low, PO-2 late, PO-3 waiting |  | pass: dashboard (company B's manager, see above) |
| 19 | manager | `list_purchase_orders` waiting | pass: PO-3 only |  | pass: PO-2 waiting |
| 20 | manager | `get_purchase_order` 4, purchase-order card | pass (asked for PO 3, see above): purchase-order card |  | not comparable: PO-4 exists only in company A; the model said so and showed B's PO-2 card |
| 21 | manager | `approve_purchase_order` 4, confirmation asked | pass: confirmation asked, then approved; the Workflow marked PO-3 sent (audit: po_mark_sent) |  | pass: asked to type PO-2 (confirmation_asked), then a yes; after the user confirmed, PO-2 was approved. The card's Ask to approve sent the request to the chat |
| 22 | manager | `reject_purchase_order` 3, confirmation asked | not run as written: the setup order (20 lid boxes) was never created, because the model asked first about doubling PO-3; so no PO-4 to reject, and the model said so instead of guessing |  | not run |
| 23 | manager | `receive_purchase_order` 2 | pass: PO-2 received, 100 ice packs into stock |  | pass: first refused while PO-2 wasn't approved; once approved, received 12 units of DIS-5L |
| 24 | manager | `update_company_settings`, confirmation asked | pass: confirmation asked, then USD and every 2 days saved; it warned that existing amounts aren't converted |  | not run |
| 25 | manager | `invite_member` as staff | pass: invited as staff, link given, no email sent |  | pass: invited as staff, no confirmation |
| | | **Total passing** | 21 of 25 (pass or also_ok); 8 and 13 had wrong wording, 22 couldn't run, 10 failed | not run | 5 of the 6 manager cases run (18, 19, 21, 23, 25); 20 not comparable; 22 and 24 not run |

## Instruction 8: hand-over

**Billing and directory listing are not built.** Neither was chosen (see "Extras left out"): the pilot companies are invoiced, and the product is not public until the pilot is done. So there are no plans, Stripe checkout or `DISTRIBUTION.md` in this step.

### Screenshots (production, 2026-12-30)

On the production URL, as a new manager whose company was loaded with sample set `company-a`:

- **Claude:** `claude.png` (stock table), `claude-1.png` (purchase-order card), `claude-2.png` (dashboard), `claude-4.png` (reorder form, not submitted). One prompt each.
- **ChatGPT:** `chatgpt.png` (purchase-order card and stock table) and `chatgpt-1.png` (dashboard), all three from one prompt asking for the three things together.
- The dashboard shows a stock value of 2,965.70, the same as oracle case 1 (`verification/oracle.md`).

### Architecture

```mermaid
flowchart LR
  subgraph Clients
    C1["claude.ai / Claude Desktop"]
    C2["ChatGPT"]
  end
  IdP["Company identity provider<br/>(OIDC or SAML, optional)"]

  subgraph Worker["Cloudflare Worker learn-mcp-step-21"]
    MCP["/mcp<br/>createMcpHandler, 23 tools"]
    AUTH["Better Auth<br/>OAuth, organizations, SSO"]
    TEN["Tenant module<br/>company, user, role per request"]
    UI["ui:// widgets<br/>stock table, reorder form,<br/>PO card, dashboard"]
    DO["Durable Object UserState<br/>org:orgId:user:userId<br/>rate limits"]
    WF["Workflow po-approval<br/>send, overdue checks"]
  end

  D1[("D1 auth database")]
  HD["Hyperdrive<br/>caching off"]
  NEON[("Neon Postgres<br/>row-level security<br/>pgvector")]
  AI["Workers AI<br/>bge-m3"]

  C1 & C2 -->|"OAuth token"| MCP
  C1 & C2 -.->|"sign in"| AUTH
  IdP -.-> AUTH
  AUTH --- D1
  MCP --> TEN
  TEN -->|"membership and role"| D1
  MCP --> DO
  MCP --> UI
  TEN -->|"one transaction,<br/>app.tenant_id set"| HD --> NEON
  MCP -->|"start, po-changed event"| WF
  WF -->|"re-checks approver"| D1
  WF --> HD
  MCP -->|"embed search text"| AI
```

- Every request: the token gives the company, the tenant module re-reads membership and role in D1, the Durable Object counts the call, and the tool runs in one Neon transaction with the company set, so row-level security filters every row.
- Every Workflow run carries the tenant envelope (`orgId`, `userId`, `requestId`) and re-checks the approver right before it sends an order.

### Setup for a new client

Shared tier, so a new company needs no new Cloudflare or Neon resource. The operator steps are only for SSO.

1. **Connect.** The manager adds a custom connector with the production URL (`https://learn-mcp-step-21.stockroom-inventory-6aa.workers.dev/mcp`): claude.ai under Settings, Connectors; ChatGPT as a custom MCP server in ChatGPT Plugins.
2. **Sign up.** On the sign-in page the manager signs up with email and password. A company is created for them, with them as manager.
3. **Settings.** "Set our currency to USD, remind me about orders every 2 days, suppliers take 5 days by default." This calls `update_company_settings` and asks to confirm. Until a currency is saved, amounts are plain numbers.
4. **Data.** Add suppliers and products by asking (`upsert_supplier`, `upsert_product`), then the opening stock as a count per product (`record_stock_movement`), then upload the return rules (`add_return_rules_document`). For a demo, the operator loads a sample set instead: `npm run db:seed -- <org id> company-a --prod`.
5. **Staff.** "Invite ali@client.com as staff" (`invite_member`) gives a link. Staff open it, sign up with that email and accept. Only a verified email can accept (see Known limits).
6. **SSO (optional).** The operator adds the client's identity provider origin to `SSO_IDP_ORIGINS` and redeploys; the manager then registers the provider for the company. Staff signing in through it join as staff.
7. **Check.** Ask "How is the stockroom doing?" and compare the dashboard with the client's own figures. Then run the client's acceptance tests (`CLIENT.md`).

### Known limits and fallbacks

| Limit | What happens | Fallback or plan |
| --- | --- | --- |
| No email service | Invitations and order sending give a link or a card. Nothing is emailed, and Stockroom can't verify an email itself, so staff who don't use SSO need their email marked verified by the operator before they can accept | SSO for clients with an identity provider; an email service is the first thing to add after the pilot |
| One stockroom per company | No locations or transfers | Add a locations table if a client has two sites |
| Rate limits | 20 writes and 60 reads a minute per user; the next call is refused with a wait time | Raise per company if a client needs it |
| Client without widgets | Each tool also returns a short text summary with the figures (M4 fix) | Works in any MCP client |
| Client without elicitation | Manager decisions use the two-call fallback: the user types the order's label | Same safety, one extra message |
| The model chooses a quantity | Seen once in the eval (case 10, M2). The tool description now says never to choose one | The order still waits for a manager's approval |
| Search by meaning | Thresholds (0.5 rules, 0.57 products) were measured on the sample data only | Exact SKU and name search always works; rerun `npm run eval:threshold` on a client's catalog |
| Currency | One currency per company; changing it doesn't convert amounts | Set it once at setup |
| Approval wait | A run waits 7 days for a decision, then ends | Approving later starts a new run |
| Neon scales to zero | The first call after a quiet period is slower | Acceptable for a stockroom; keep compute always on for a large client |
| Neon Free compute | The eval used up the free compute hours on one branch | Production runs on the Launch plan (see Price) |
| Not tested | Claude Desktop, and ChatGPT as staff (eval not run) | Run before the first paying client |
| No CSV import, no dedicated database | Catalogs are entered through chat; every company is on shared tables | Queues import and the enterprise tier come back when a client asks |

### Three-minute demo script

Staging, company A's sample data, two chats side by side: one signed in as staff, one as manager.

| Time | Who | Say or do | What they see |
| --- | --- | --- | --- |
| 0:00 | You | "Your staff check stock and order by asking. A manager approves every order. Each company sees only its own data." | |
| 0:20 | Staff | "What's running low?" | Stock table: ICE-PK, BOX-M and LID-12 below their reorder point |
| 0:45 | Staff | "Let's reorder what's low from Bluewave." | Reorder form, prefilled with reorder quantities. Change one number, submit. A new purchase order, waiting for approval |
| 1:15 | Staff | "Approve it." | Refused: staff can't approve. Point out the role check |
| 1:30 | Manager | "How is the stockroom doing?" | Dashboard: stock value, low items, PO-2 late, orders waiting |
| 1:55 | Manager | "Show me the new order, then approve it." | Purchase-order card, a confirmation asked, then approved and marked sent by the Workflow |
| 2:25 | Staff | "How do we send back a damaged carton?" | An answer citing the return rules document and line |
| 2:45 | You | "Everything is in the audit log, every company is isolated by the database itself, and it works in ChatGPT too." | Optional: the same question in ChatGPT |

If a step fails live, show the text summary in the reply: every tool returns the figures in text too.

### Suggested monthly price

**Suggested: USD 49 per company per month, up to 10 users, invoiced during the pilot.** The target market is international: small distributors and retailers abroad (for example the US and UK), priced in USD. A price for Pakistan would need its own reasoning, in PKR. The first two pilot companies get the first month free in return for feedback and the acceptance tests.

**What it costs to run** (checked on 2026-12-28):

| Item | Price | Source | For the pilot | Label |
| --- | --- | --- | --- | --- |
| Workers Paid | USD 5 a month per account; 10 million requests and 30 million CPU ms included | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) | Fixed USD 5; a small company makes a few thousand calls a month | Verified (price), Inferred (usage) |
| D1 | 25 billion rows read, 50 million written, 5 GB included on Paid | same page | Inside the included usage | Verified (price), Inferred (usage) |
| Hyperdrive | Unlimited queries on Paid | same page | 0 | Verified |
| Durable Objects | 1 million requests and 400,000 GB-s included | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) | One request per tool call: inside the included usage | Verified (price), Inferred (usage) |
| Workflows | 500,000 steps and 1 GB-month included; no CPU while waiting | [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/) | A few steps per order: inside the included usage | Verified (price), Inferred (usage) |
| Workers AI | 10,000 neurons a day free; bge-m3 USD 0.012 per million input tokens | [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) | Searches and catalog saves stay in the free allowance | Verified (price), Inferred (usage) |
| Neon Launch | No minimum; USD 0.106 per CU-hour, USD 0.35 per GB-month | [Neon pricing](https://neon.com/pricing) | About 2 active hours a day at 0.25 CU is 15 CU-hours, about USD 1.60 a month per busy company; storage well under 1 GB | Verified (price), Inferred (usage) |

So the platform costs about **USD 5 fixed plus under USD 2 per company a month** at pilot scale (Inferred). The Neon Free plan is not enough for production: the eval alone used up a branch's compute.

**Why 49 and not cost plus a margin:**

- Running cost is tiny next to the value, so cost is the floor, not the price. The price pays for support, onboarding (setup steps above, about two hours per company) and improvements.
- One avoided stock-out or one late order caught pays for a month for a small distributor (Inferred, to be checked in the `CLIENT.md` interview).
- Per company, not per user, so a manager isn't put off inviting staff, and it matches how Stockroom already sells the sales assistant. The 10-user cap (a contract term for now; the code doesn't enforce it, since billing isn't built) and the rate limits keep the cost per company predictable.
- At 10 companies that is USD 490 a month against about USD 25 of platform cost (Inferred). Self-serve billing (step 20) comes back when companies sign up on their own.

## Reflection

- **What I learned:** I learned to reuse an app I had already built. Stockroom's sales assistant from steps 1 to 20 became the base for the new Stockroom Inventory: I kept its sign-in, tenant module, database helpers and widget build, and replaced only the sales parts. I also learned how an oracle works. I made an answer key from the sample data without looking at the server's code, then compared the AI's answers with it: did Claude choose the right tool and show the right widget, and were the numbers the tools returned the same as my answer key.
