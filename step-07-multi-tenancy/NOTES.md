# Step 07 notes

**Live server:** https://learn-mcp-step-07.fde-bootcamp.workers.dev/mcp (deployed 2026-12-07, version `8894a92e`)

The decision record, the plan and the cross-tenant results are in [TENANCY.md](TENANCY.md). These notes cover the resources, the deploy and the live test in Claude and ChatGPT.

## Resources for this step

| Resource | Name | Used for |
| --- | --- | --- |
| Worker | `learn-mcp-step-07` | The MCP server and the OAuth server |
| D1 | `learn-mcp-step-07-auth` | Sign-in data: users, companies, members, invitations, OAuth |
| KV | `learn-mcp-step-07-config` (`CONFIG_CACHE`) | 60-second cache of each company's settings, keys `org:<orgId>:settings` |
| Hyperdrive | `HYPERDRIVE` | Shared tier: Neon project `learn-mcp-step-07`, branch `step-07` |
| Hyperdrive | `HYPERDRIVE_ENTERPRISE_1` | Enterprise tier: its own Neon project `learn-mcp-step-07-enterprise-1`, branch `step-07` |
| Neon branches | `step-07-dev` in both projects | `npm run dev` |

Both Hyperdrive configs have query caching off. All four databases are at migration `0009_company_settings.sql` (`npm run db:migrate:all`, then with `--prod`).

## Deploy

- The production `BETTER_AUTH_SECRET` is new (made with `npx auth secret`), not the local one. A new Worker can't take `wrangler secret put` before it exists, so the first deploy was `npx wrangler deploy --secrets-file .env.deploy` (a git-ignored file). `wrangler secret list` shows it as `secret_text`.
- `SSO_IDP_ORIGINS` is empty, so no company can register an identity provider in production yet.
- Checked after the deploy: `/mcp` with no token answers 401, the protected-resource metadata points at `/api/auth`, `/sign-in` loads.
- Picker check before the manual test: a throwaway user in two companies connected three times (first company, second, first again) against the deployed server. Every time it went `/select-company` to `/consent`, with no loop, and the token and `list_my_companies` named the company picked. The throwaway user and its companies were then deleted from D1.

## The live test

Two people, two clients, two tiers:

| Person | Client | Companies |
| --- | --- | --- |
| Alice | Claude | Alice's company (admin) |
| Bob | ChatGPT | Bob's company (admin), and Alice's company (member, by invitation) |

| Company | Tier | Database | Orders |
| --- | --- | --- | --- |
| Alice's company (A) | shared | `HYPERDRIVE` | 130 seeded + 1 made in the test (`SO-10131`) |
| Bob's company (B) | enterprise | `HYPERDRIVE_ENTERPRISE_1` | 130 seeded |

Set up as an operator: `npm run db:tenant -- <B> enterprise --db HYPERDRIVE_ENTERPRISE_1 --prod`, then `npm run db:seed -- <id> --prod` for each company (tier first, then seed). Bob's email was marked verified in D1 by hand so he could accept the invitation, because the server sends no email (TENANCY.md, section 7).

What happened:

1. **Claude, Alice:** `list_my_companies` said Alice's company, admin, her only company. `list_orders` showed its five newest orders.
2. **Claude, Alice:** saved the settings (PKR, fiscal year from July, large sales from 50,000), then created order `SO-10131`.
3. **Claude, Alice:** invited Bob as a member. The tool returned an `/accept-invitation` link and said no email is sent.
4. **Bob** opened the link in his own browser, signed in and accepted. D1 shows the invitation `accepted` and Bob a `member` of Alice's company.
5. **ChatGPT, Bob:** on reconnecting, the picker offered both companies. He picked Alice's company first, then reconnected and picked Bob's company.
6. In Alice's company, ChatGPT reported Bob as a member there and an admin in his own company.
7. **ChatGPT, Bob, connected for Bob's company:** asked for `SO-10131`, Alice's new order. Not found: B's connection only reaches B's 130 orders, in B's own database.
8. **ChatGPT, Bob, connected for Bob's company:** `list_my_companies` showed Bob's company as this connection (admin) and Alice's company as the other (member), and said to reconnect to switch.
9. **ChatGPT, Bob, connected for Alice's company as a member:** asked to change the currency to USD. Refused: only a company admin can. Checked afterwards as the owner: company A's currency is still PKR.

Screenshots:

| File | Shows |
| --- | --- |
| `claude-3.png` | Alice: which company and role, and her five newest orders |
| `claude-2.png` | Alice: settings saved as admin, and order `SO-10131` created |
| `claude.png` | Alice: inviting Bob, with the accept link |
| `invitation-page.png` | The company picker for Bob, with both companies |
| `chatgpt.png` | Bob, connected for Alice's company: member there, admin in his own |
| `chatgpt-2.png` | Bob, connected for his own company (B), asking for Alice's order `SO-10131`: not found among B's 130 orders |
| `chatgpt-3.png` | Bob, connected for his own company: admin there, member in Alice's, reconnect to switch |
| `chatgpt-4.png` | Bob, a member in Alice's company, trying to change the currency to USD: permission denied |

## Which database each company's queries reached

1. **The log line.** Every `/mcp` call now logs one `mcp_request` line with the company, user, role, `tier`, `database`, tool and status, and no data (`src/index.ts`, tested in `test/tenant-router.test.ts`). Watch it with `npx wrangler tail learn-mcp-step-07 --search mcp_request`, or in the dashboard's Workers Logs. Alice's calls say `"tier":"shared","database":"HYPERDRIVE"`; Bob's calls for his own company say `"tier":"enterprise","database":"HYPERDRIVE_ENTERPRISE_1"`.
2. **The rows themselves**, counted as the owner after the test:

   | Database | Company A | Company B |
   | --- | --- | --- |
   | `HYPERDRIVE` (shared) | 131 orders, latest `SO-10131`, settings PKR / July / 50,000 | none |
   | `HYPERDRIVE_ENTERPRISE_1` (dedicated) | none | 130 orders, latest `SO-10130`, no settings |

   Alice's new order and settings landed only in the shared database, and nothing of B's is there.

## What I found while testing

- **One browser holds one sign-in.** Claude and ChatGPT both open Stockroom's sign-in in the same browser, so the last person to sign in is who the next connection is for. Reconnecting Claude after Bob had signed in skipped the sign-in page and went straight to Allow/Deny, as Bob. Test each person in their own browser profile, or clear the site's cookies first.
- **The consent page doesn't say who is signed in or for which company,** and has no "use another account" option. That is why the case above is easy to miss. To fix in a later step: show "Signed in as ..., for ..." and a sign-out button on `/consent`.
- **The picker shows only for someone in two or more companies.** Alice has one company, so she goes straight to consent. That is by design.
- **Any signed-in user can create a company** through Better Auth's `/api/auth/organization/create`. There is no page for it, but the endpoint is open. Not harmful today (the creator is only admin of the new, empty company), but worth closing or documenting later.

## Tests

`npm test`: 279 passing in the last full run, plus the log-line test added for the deploy (passing in `test/tenant-router.test.ts`). They include the cross-tenant suite in `test/tenancy/` (71 attempts from one company to reach the other, all refused; TENANCY.md, section 9).

## Reflection

- **What I learned:** I learned the three isolation models and when to pick each one, how a tenant router sends every company to its own database, the full life of a company (settings, inviting people, removing them), and how to prove isolation with a cross-tenant test suite that tries to break in on purpose.
- **What was hard and how I got past it:** My tests went from about 4 minutes to 9, and sometimes failed with a dropped connection, because every call now looked up where the company lives; running the two lookups side by side and giving the tests more time fixed it. In Claude the company picker didn't show when I reconnected, and I found out that one person had only one company and that my browser was still signed in as the other user, so I now test each person in their own browser profile.
- **What I will learn next on my own:** I'll do step 08 next, and on my own I'll study three lessons from the book again: one company per transaction, 19.11 on per-company rules and settings, and 19.12 on proving isolation.
