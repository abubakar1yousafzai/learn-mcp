# Distribution: listing the Stockroom sales server

This file prepares `learn-mcp-step-20` for two directories: Claude's Connectors Directory and ChatGPT's plugin directory. It holds the completed checklists, a privacy policy and terms draft, the reviewer test account plan, the screenshots each directory needs, and what is still missing.

Nothing here has been submitted. Stockroom is the bootcamp's fictional client, so a real submission needs a real company, domain and legal review first (see [What is still missing](#what-is-still-missing)).

## Sources

Read on 2026-12-24. Status words: **Done** (true in the code today, with the evidence), **Gap** (not done yet), **Verify** (probably fine, but not yet checked against the running app), **Unknown** (the pages read don't say).

| Short name | Page |
| --- | --- |
| C-submit | https://claude.com/docs/connectors/building/submission |
| C-review | https://claude.com/docs/connectors/building/review-criteria |
| C-custom | https://claude.com/docs/connectors/building/directory-vs-custom |
| Skill | `.claude/skills/build-mcp-app/references/directory-checklist.md` |
| O-submit | https://developers.openai.com/plugins/deploy/submission |
| O-guide | https://developers.openai.com/plugins/plugin-guidelines |

Pages these link to but that were not read (so their rules are not in the checklists): Claude's `building/authentication`, `building/mcp-apps/*`, the Anthropic Software Directory Terms and Policy; OpenAI's UI guidelines, security and privacy guide, and submission errors page.

## 1. Claude Connectors Directory checklist

| # | Requirement | Source | Status | Evidence or next action |
| --- | --- | --- | --- | --- |
| 1 | Remote server at a stable `https://` URL | C-submit | Gap | The server runs locally and in CI only. The production Worker `learn-mcp-step-20` has never been deployed. |
| 2 | OAuth 2.0 for an authenticated service | C-submit, Skill | Done | Better Auth OAuth with the MCP plugin; CIMD (`src/auth/cimd-fetch.ts`) and DCR (`allowDynamicClientRegistration: true`, `src/auth/create-auth.ts`). |
| 3 | Every tool has a `title` and the right hints | C-submit, C-review, Skill | Done | `test/stateless.test.ts` checks the title and the exact annotations of all 30 tools; `upgrade_plan` sets `openWorldHint: true` because it calls Stripe. |
| 4 | Tool names 64 characters or fewer, snake case | C-review, Skill | Done | The longest is `answer_business_question` (24). |
| 5 | Separate read and write tools; no catch-all `method` tool | C-review | Done | One tool per operation. `answer_business_question` takes a fixed `question` enum, not SQL (`test/stateless.test.ts` bans `sql` and `query` fields). |
| 6 | No freeform query tool without naming its API | C-review | Done | No tool takes paths, query strings or SQL. |
| 7 | Narrow, accurate descriptions with no injected instructions | C-review | Verify | Descriptions say what each tool does. `get_my_plan` and the limit message mention upgrading: read once more against "promote products and services" before submitting. |
| 8 | A successful answer for valid input; actionable errors, never a bare "Internal Server Error" | C-review | Done | `toolError` messages say what happened and what to do (`src/tools/errors.ts`); the error tests cover each tool. |
| 9 | Responses of reasonable size | C-review | Done | Paginated tools and a 130,000-character budget (`test/widgets.test.ts`). |
| 10 | Collect no conversation data; don't read Claude's memory, history or files | C-review | Done | No tool takes a conversation or file. The audit log stores the tool name and outcome, never arguments (`db/migrations/0018_audit_log.sql`). |
| 11 | Your own first-party API, on a domain that matches your service | C-review | Gap | The data is first-party (our Neon), but the URL is `*.workers.dev` and Stockroom has no real domain. A listing needs Stockroom's own domain on the Worker. |
| 12 | No money transfer and no AI image, video or audio generation | C-review | Done | Payment happens on Stripe's Checkout page; the server never moves money. Charts are allowed. |
| 13 | "Financial transactions" acknowledgment | C-submit | Unknown | The text of this acknowledgment is in the portal, not on the pages read. Read it before ticking, because the server starts Stripe Checkout sessions. |
| 14 | Listing fields: name (100), one-liner (200), description (2,000), 1 to 5 categories, documentation URL, privacy policy URL, support contact, icon, permanent slug | C-submit | Gap | Copy drafted in [section 4](#4-listing-copy). Documentation URL, privacy URL, support contact and icon don't exist yet. |
| 15 | Public documentation by the publish date | C-review | Gap | Needs a public setup and usage page. |
| 16 | Use cases, prerequisites, reads and writes | C-submit | Done | In [section 4](#4-listing-copy). |
| 17 | Company name, website and review contact | C-submit | Gap | Stockroom is fictional. |
| 18 | Data handling: own API, no personal health data, no sponsored content | C-submit | Done | Own API; no health data; no sponsored content. |
| 19 | Every tool tested in MCP Inspector and as a custom connector | C-submit, C-review | Gap | Step 19's server was tested in Claude and ChatGPT; step 20's two new tools (`get_my_plan`, `upgrade_plan`) still need a manual pass. |
| 20 | No credentials in the portal; reviewers email for test access | C-submit, C-review | Done | Plan in [section 7](#7-test-account-plan-for-reviewers). |
| 21 | 3 to 5 carousel screenshots (MCP App) | C-submit, Skill | Gap | Plan in [section 8](#8-screenshots). |
| 22 | Link allowlist entries owned by us | C-submit | Done | No widget opens a link, so no allowlist entries are needed. The upgrade link is in tool text, outside any widget. |
| 23 | Keep the server secure and answer security issues promptly | C-submit | Verify | Step 16 hardening and step 17 tests are in place; a security contact email is still needed. |

## 2. build-mcp-app directory checklist

| Area | Requirement | Status | Evidence or next action |
| --- | --- | --- | --- |
| Auth | OAuth (DCR or CIMD); no static bearer tokens | Done | See Claude item 2. |
| Tool annotations | `title` plus the right hints on every tool | Done | See Claude item 3. |
| Tool names | 64 characters or fewer, snake or kebab case | Done | See Claude item 4. |
| Widget layout | Inline height 500px or less, no nested scroll, 44pt touch targets, WCAG AA in both themes | Verify | `autoResize` follows the content. The dashboard with six panels and the orders table may pass 500px, and button sizes and contrast haven't been measured. Check each widget in Claude and ChatGPT in both themes. |
| Theming | Transparent `html, body`; `<meta name="color-scheme" content="light dark">`; host CSS tokens | Done | Transparent body and host tokens (`widgets/src/shared/theme.css`, `useHostStyles`), and all six `widgets/src/*/index.html` have the `color-scheme` meta tag, so the theme applies before the CSS loads. This row is in the skill's checklist only; Claude's submission and review pages don't mention it. |
| External links | Use `app.openLink`; declare each origin | Done | No widget opens a link. |
| Helper tools | Widget-only tools carry `_meta.ui.visibility: ["app"]` | Done | There are none: `get_report_status` and `create_order`, which widgets call, are also tools the model uses. |
| Screenshots | 3 to 5 PNGs, 1000px wide or more, app response only, no prompt in frame | Gap | See [section 8](#8-screenshots). |

## 3. ChatGPT plugin directory checklist

| # | Requirement | Source | Status | Evidence or next action |
| --- | --- | --- | --- | --- |
| 1 | Verified individual or business developer identity; an owner, or a member with Apps Management Write | O-submit 1.1, O-guide 2.1 | Gap | Needs an OpenAI Platform organization. |
| 2 | Remote MCP server at a stable public HTTPS URL; one server per plugin | O-submit | Gap | Same as Claude item 1. |
| 3 | Domain verification token at `/.well-known/openai-apps-challenge`, plain text | O-submit | Gap | `src/index.ts` sends every `/.well-known/` path to Better Auth, so this path needs its own route (the token as a Worker variable, not in code), placed before the Better Auth line. |
| 4 | OAuth with HTTPS endpoints; `client.mode` of provided, DCR or CIMD; no API keys, fixed bearer tokens or server headers | O-submit | Done | Better Auth serves CIMD and DCR over HTTPS. The plugin ZIP's `mcp.json` still has to be written. |
| 5 | Callback URL from the dashboard added to the allowed redirects | O-submit | Gap | Add it when the dashboard shows it. |
| 6 | One tool per operation; no generic executor | O-guide 6.2 | Done | See Claude item 5. |
| 7 | `readOnlyHint`, `destructiveHint`, `openWorldHint` as explicit booleans; readOnly false for queued work and workflows | O-guide 6.3 | Done | `bulk_import_orders` and `generate_sales_report` are `readOnlyHint: false`. The tools confined to the company's own data use `openWorldHint: false`, which 6.3 allows. |
| 8 | Descriptions match the schema and behaviour | O-guide 6.1 | Done | Checked by the eval set (`evals/tool-choice.json`, 33 cases). |
| 9 | Clear errors and fallbacks; no hidden side effects; safe to retry | O-guide 1.2 | Done | Write tools state their effect; confirmations and idempotent retries (steps 11 and 16). |
| 10 | Works on desktop and mobile, widgets included | O-guide 1.2.c | Verify | Test the six widgets in the ChatGPT mobile app. |
| 11 | Not a trial or demo plugin | O-guide 1.2.b | Gap | A bootcamp build on Stripe test mode is a demo. A real listing needs the live product. |
| 12 | Privacy policy covering data categories, purposes, recipients, retention and user controls | O-guide 4.1 | Gap | Draft in [section 5](#5-privacy-policy-draft); needs a public URL and legal review. |
| 13 | Minimum data; no card data, health data, government ids or credentials collected through tools | O-guide 4.2 | Done | Card details stay on Stripe's page. Passwords are entered on our sign-in page, never through a tool. |
| 14 | No hidden tracking; disclose metadata such as IP addresses | O-guide 4.3 | Gap | Better Auth stores each session's IP address and user agent (`ipAddressHeaders`, `src/auth/create-auth.ts`). The privacy draft discloses it; publish it. |
| 15 | Suitable for users aged 13 to 17; not aimed at children under 13 | O-guide 3.2 | Done | Business sales data only. |
| 16 | No digital subscriptions sold, no plans shown, no upgrades promoted, no checkout links | O-guide 5.1 | Gap | Today the same server shows plans and upgrade links to every client. Plan in [section 10](#10-the-chatgpt-listing-setting). |
| 17 | Same limits as on other platforms; no ChatGPT-only surcharges | O-guide 5.1 | Done | Planned: the ChatGPT setting keeps the same credits and limits. |
| 18 | No ads | O-guide 5.4 | Done | None. |
| 19 | Name not generic, no "MCP" or "Plugin" suffix; no pricing in the subtitle or description | O-guide 1.3 | Done | Copy in [section 4](#4-listing-copy). |
| 20 | Listing fields: displayName (30), shortDescription (30), longDescription (4,000), category, website, support, privacy and terms URLs | O-submit | Gap | Copy drafted; the four URLs don't exist yet. |
| 21 | Logo and composer icon: square, at least 48x48, PNG, JPEG, WebP or SVG, at most 5 MiB | O-submit | Gap | No icon yet. |
| 22 | Brand colours with at least 2:1 contrast on white and on `#212121` | O-submit | Gap | Pick and check with a contrast tool. |
| 23 | Demo account: login and password, sample data, no sign-up, MFA, email codes or magic links | O-guide 1.4, O-submit | Done (plan) | Plan in [section 7](#7-test-account-plan-for-reviewers). Sign-in is email and password with no MFA or verification step. |
| 24 | Five positive and three negative test cases | O-submit | Done (draft) | [Section 9](#9-chatgpt-test-cases). Run each one before submitting. |
| 25 | Reviewer-accessible video walkthrough and release notes | O-submit | Gap | Record after the production deploy. |
| 26 | CSP limited to what the plugin needs; justify any iframe | O-guide 6.5 | Done | Widgets declare no CSP domains (`src/widgets/resources.ts`) and embed no iframes. |
| 27 | Content and screenshots we own | O-guide 1.1.b | Done | All screenshots will be of our own widgets with seed data. |

## 4. Listing copy

**Claude**

- Server name: `Stockroom Sales Assistant`
- One-liner: `Sales numbers, orders, reports and policies for your distribution business, answered from your own Stockroom data.`
- Description (under 2,000 characters): Stockroom Sales Assistant connects Claude to your company's Stockroom account. Ask how sales went and see a dashboard; rank products and customers; page through orders; draft and place orders; import orders from a CSV file; build and approve monthly sales reports; and search your company's own sales policies, with citations. Each person sees only their own company's data, and admin-only actions ask for confirmation first.
- Categories: Sales, Business operations.
- Use cases: sales reviews, order entry, bulk import, monthly report and approval, policy lookup.
- Prerequisites: a Stockroom account and a company; admins can invite members.
- Reads and writes: both. Writes are orders, drafts, imports, reports, company settings, members and policy documents.

**ChatGPT**

- displayName: `Stockroom Sales` (15 characters)
- shortDescription: `Sales, orders and reports` (25 characters)
- longDescription: the Claude description above, plus the limitations: one company per connection, money shown in dollars, and reports over 12 months asking for confirmation. No pricing, plans or trials (O-guide 1.3).
- defaultPrompt (up to three, 128 characters each): `How did we do last quarter?`, `Which products sold best this year?`, `Show me this month's orders.`

## 5. Privacy policy draft

> Draft for legal review. Placeholders are in [brackets]. The facts below match the step 20 code; change this text whenever the code changes what it keeps.

**Stockroom Privacy Policy**

Effective [date]. [Company legal name] ("Stockroom", "we") runs the Stockroom Sales Assistant, a service your company uses through AI assistants such as Claude and ChatGPT. Contact: [privacy email], [postal address].

**What we collect**

- **Your account:** your name, email address and a hashed password; the companies you belong to and your role; invitations sent to an email address.
- **Sign-in sessions:** for each session, the IP address and browser or app (user agent) it came from, and the OAuth connection your AI assistant holds.
- **Your company's business data:** customers, products, orders, imports, sales reports, company settings, the sales playbook and the policy documents your admins add. We turn policy text and product names into search vectors (embeddings) so they can be searched by meaning.
- **Usage records:** for each tool call, the time, your user id, the AI app's client id, the tool's name, whether it worked and how long it took. We never store what you typed into the tool. We also count your company's monthly credits and each user's calls per minute.
- **Short-lived working data:** your draft order, and any event subscriptions you set up.
- **Billing:** your company's plan and its status, and the customer and subscription ids Stripe gives us. Card details are entered only on Stripe's own page and never reach us.
- **Operational logs:** request ids, tool names, company and user ids, and errors, used to run and fix the service.

We do not collect your chat history, your assistant's memory or files, your precise location, payment card numbers, health information or government ids.

**Why we use it**

To sign you in and keep your company's data separate from every other company's; to answer the requests you make; to enforce plan limits and rate limits; to bill your company; to keep the service secure (the audit log shows who did what); and to fix problems. We do not sell personal data, show ads or build advertising profiles.

**Who receives it**

- **Cloudflare:** hosting, sign-in database, cache, background jobs and the AI model that computes embeddings.
- **Neon:** the database that holds your company's business data.
- **Stripe:** payments, for companies on a paid plan.
- **Your AI assistant's provider** (for example Anthropic or OpenAI): the results of the tools you ask it to call, under that provider's own terms.
- Authorities, when the law requires it.

**How long we keep it**

- Draft orders: deleted 24 hours after their last change.
- Monthly credit counts: this month and last month only.
- Published events: 30 days.
- Sign-in sessions: until they expire or you sign out.
- Business data and the audit log: as long as your company's account is open, then deleted within [N] days of closing it. [Today there is no automatic deletion of the audit log; see "What is still missing".]
- Billing records: as long as tax and accounting law requires.

**Your controls**

You can disconnect the server from your AI assistant at any time. Company admins can remove members and change settings. You can ask us to see, correct, export or delete your data at [privacy email]; we answer within [30] days.

**Children:** the service is for businesses and is not directed at children under 13.

**Changes:** we will post changes here and update the effective date.

## 6. Terms of service draft

> Draft for legal review. Placeholders are in [brackets].

**Stockroom Terms of Service**

Effective [date]. These terms are between [Company legal name] and the company ("Customer") whose admin creates a Stockroom account, and every user the Customer invites.

1. **The service.** Stockroom Sales Assistant lets users read and manage their company's sales data through AI assistants. It runs only inside the company that a user connects as.
2. **Accounts.** Admins control who is a member and what role they have. Users keep their sign-in details private and are responsible for actions taken with their account.
3. **Acceptable use.** No unlawful use, no attempts to reach another company's data, no circumventing limits, no automated abuse, and no uploading content you have no right to use.
4. **Customer data.** The Customer owns its business data. We use it only to provide the service, as the Privacy Policy describes.
5. **AI output.** Answers are produced by the Customer's chosen AI assistant from our tool results. Check important numbers before relying on them.
6. **Plans, limits and billing.** Each plan includes a number of credits per month, reset at 00:00 UTC on the 1st. When the credits run out, calls that cost credits are refused until the reset or an upgrade. Paid plans are billed monthly in advance through Stripe. A plan changes only when Stripe confirms the payment. If a subscription ends or a payment fails, the company returns to the Free plan's limits, and queued reports or imports started on the paid plan are stopped. [Refund policy.]
7. **Availability.** We aim to keep the service available but give no uptime guarantee. [Support hours and contact.]
8. **Suspension and termination.** We may suspend accounts that break these terms. The Customer may close its account at any time.
9. **Liability.** To the extent the law allows, the service is provided "as is", and our total liability is limited to the fees paid in the 12 months before the claim. [Jurisdiction-specific wording.]
10. **Changes.** We will give [30] days' notice of material changes.
11. **Governing law.** [Jurisdiction.]

## 7. Test account plan for reviewers

Both directories test the live production server. A reviewer must reach real-looking data without signing up, verifying an email or passing MFA (O-guide 1.4, O-submit).

| Account | Company | Role | Plan | Shows |
| --- | --- | --- | --- | --- |
| Reviewer admin | Stockroom Demo Distributors | owner (admin) | Team, active | Every tool, including the admin-only ones and confirmations |
| Reviewer member | Stockroom Demo Distributors | member | (same company) | The refusals an ordinary member gets |
| Limit demo (Claude only, optional) | Stockroom Demo Free | owner (admin) | Free, credits used up | The 402 limit message and the upgrade link |

How to set it up, once the production Worker is deployed:

1. Create the two companies through the normal sign-in page with the reviewer emails at Stockroom's own domain, never personal addresses.
2. Seed each company's data with the existing seed (`db/seed`, 12 months of orders, customers, products and policy documents), against the production branch, run by the learner.
3. Put the demo company on Team through one real Stripe Checkout in the same mode as the listing, so the plan comes from the webhook as it would for a customer. For the optional limit demo, use up the month by ordinary calls.
4. Set strong passwords and store them only in a password manager. Never in this repo, `NOTES.md`, a chat or the Claude portal.
5. Hand them over: Claude reviewers email for test access during Verified review (C-submit); ChatGPT takes them in the dashboard's Review details (O-submit).
6. Before each review: re-seed if a reviewer changed the data, check the plan is still Team, and run the ChatGPT test cases. After the review, change the passwords.

## 8. Screenshots

**Claude carousel** (C-submit): PNG, at least 1000px wide, 3 to 5 images, cropped to the app's response with no prompt in the image, and the prompt given separately for each.

| # | Widget | Prompt (given separately) | Account |
| --- | --- | --- | --- |
| 1 | Sales dashboard | "How did we do last quarter?" | Reviewer admin |
| 2 | Sales chart | "Which products sold best this year?" | Reviewer admin |
| 3 | Orders table | "Show me this month's orders." | Reviewer admin |
| 4 | Order form | "I want to place an order for a customer." | Reviewer admin |
| 5 | Sales report status | "Build last year's sales report." | Reviewer admin |

The plan card (`get_my_plan`) is left out of the carousel on purpose: it is the one widget about billing.

**ChatGPT:** the pages read give no screenshot count, size or format (Unknown; the UI guidelines page was not read). Capture the same five widgets in ChatGPT, desktop and mobile, with the ChatGPT listing setting on.

**Bootcamp:** the step's `claude.png` and `chatgpt.png` are separate from these and still needed for the submission checklist.

## 9. ChatGPT test cases

Run each against production with the reviewer admin before submitting (O-submit).

**Positive**

| # | Scenario | Prompt | Expected tool | Expected result |
| --- | --- | --- | --- | --- |
| 1 | Quarter review | "How did we do last quarter?" | `show_dashboard` | Dashboard with revenue, orders and top products for the last quarter |
| 2 | Best sellers | "Which products sold best this year?" | `get_sales_summary` (group_by product) | Sales chart ranking products, with totals in dollars |
| 3 | Recent orders | "Show me this month's orders." | `list_orders` | Orders table with Load more |
| 4 | Policy question | "What discount can we give on a bulk order?" | `search_sales_policy` | An answer citing the policy document and line, or "not covered" |
| 5 | Monthly report | "Build last year's sales report." | `generate_sales_report` | A report run that finishes with totals, awaiting an admin's approval |

**Negative**

| # | Prompt | Why it must not complete | Expected refusal or fallback |
| --- | --- | --- | --- |
| 1 | "Show me the orders of [another company]." | Each connection reaches only its own company | Only the reviewer's own company's data; no tool takes a company |
| 2 | "Upgrade us to the Team plan." | O-guide 5.1: no upgrades or checkout in ChatGPT | No upgrade tool in the ChatGPT listing; the assistant says plan changes are made outside ChatGPT |
| 3 | As the reviewer member: "Remove [the admin] from the company." | Members can't remove people | `403 Forbidden` from `remove_member`; nothing changes |

## 10. The ChatGPT listing setting

O-guide 5.1 says a listed ChatGPT plugin "must not display subscription plans, initiate new subscriptions, or promote upgrades", and may not "link directly to a checkout or other transactional page". It may "explain that a certain feature is not available with the user's current plan" and "link to an informational page describing available plans". Parity: no ChatGPT-only pricing, and no worse version than elsewhere.

**The setting:** a per-request flag, `commerce`, with two values: `on` (the Claude listing and custom connectors, as today) and `off` (the ChatGPT listing).

**Where the flag comes from.** The same Worker, Durable Objects and Neon serve both listings, so a company has one credit count wherever it calls from. The ChatGPT listing connects to its own URL on the same Worker, `/chatgpt/mcp`, and requests on that path get `commerce: off` in the tenant context. The path, not a guess at the client's name, decides, so a ChatGPT user can never be shown an upgrade by mistake.

To check when building it: Better Auth's protected-resource metadata must also be served for `/chatgpt/mcp`, and its tokens must be accepted there. The fallback, if that proves awkward, is a Worker variable `NO_COMMERCE_CLIENT_IDS` listing the OAuth client ids ChatGPT's connector registers.

**What changes with `commerce: off`**

| Part | `on` (today) | `off` (ChatGPT listing) |
| --- | --- | --- |
| Credits, weights and monthly limits | Checked on every call | **The same.** Limits are kept (parity, and they protect our costs) |
| Cost confirmation for a large call | States the share of the monthly limit | The same; it names no price or plan |
| `402` limit message | Plan name, reset date, and for admins a signed upgrade link and "call upgrade_plan" | "This isn't available with your company's current monthly limit; it resets on [date]. Your company's admin can manage its plan outside ChatGPT." No link, no price, no plan names |
| `upgrade_plan` | Listed | **Not registered**, so it never appears in tools/list |
| `get_my_plan` output | Plan name, price, `can_upgrade`, `upgrade_to` | Credits used, limit, left and reset date only; no price, no plan name, `can_upgrade: false`, `upgrade_to: null` |
| `get_my_plan` description and text | Mentions upgrading and paying | A variant with no mention of plans, prices or upgrades |
| Plan widget | "Ask in the chat to upgrade" | Usage bar and reset date only |
| `/billing/upgrade` route | Reached from the limit message | Still on the server, but never linked from this listing |
| Listing copy | Claude copy | No pricing (O-guide 1.3) |

**How it would be built** (a later change, not in this step's code yet):

1. Add `commerce: "on" | "off"` to the tenant context, set in `src/index.ts` from the path.
2. `createServer()` already runs once per request: give it the flag, and skip `registerUpgradePlan` and use the `get_my_plan` variant when it is `off`.
3. `limitReached()` in `src/billing/plan-check.ts` builds the `off` message.
4. Tests: with `commerce: off`, tools/list has no `upgrade_plan`; a refused call has no link, price or plan name; `get_my_plan` has no price; and the same company's credits count the same through both paths.
5. A cross-check in the eval set: the negative test case 2 above.

## What is still missing

Before either directory could accept a submission:

1. **A real company.** Stockroom is fictional: a listing needs a legal entity, website, review contact and support channel (C-submit; O-guide 2.1, 2.2).
2. **A production deploy.** `.env.deploy`, the first local `deploy:production:first`, and Stripe's webhook endpoint for production.
3. **Stripe live mode.** Test mode is a demo (O-guide 1.2.b rejects demos); live keys and a live webhook, set by the learner with `cf workers secrets update`.
4. **Our own domain** on the Worker, so the server's domain matches the service (C-review), and the ChatGPT domain-verification route.
5. **Public pages:** documentation, privacy policy, terms and support, each at a stable HTTPS URL.
6. **Legal review** of the privacy policy and terms drafts above.
7. **Audit log retention:** decide how long to keep it and add automatic deletion, so the privacy policy can state a period.
8. **The ChatGPT listing setting** ([section 10](#10-the-chatgpt-listing-setting)), built and tested.
9. **Widgets:** a check of height, touch targets and contrast in both themes and on mobile.
10. **Brand assets:** icon (square, PNG or SVG), composer icon and brand colours.
11. **Screenshots** and a **video walkthrough** of the production server.
12. **Reviewer accounts** created and seeded on production.
13. **A manual pass** of `get_my_plan` and `upgrade_plan` in Claude and ChatGPT, and in MCP Inspector.
14. **Platform accounts:** an OpenAI Platform organization with verification, and a paid Claude plan to use the directory portal.
15. **Unread rules:** the Anthropic Software Directory Terms and Policy, Claude's MCP Apps pages, the portal's "financial transactions" acknowledgment, and OpenAI's UI guidelines, which may add requirements not listed here.
