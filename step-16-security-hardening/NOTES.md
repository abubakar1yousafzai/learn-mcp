# Step 16 notes: Security Hardening

Live server: https://learn-mcp-step-16.fde-bootcamp-1-2.workers.dev/mcp
Route: FDE Hackathon, on my own
Hours: in class 5 (my build sessions) · at home 3 · total 8

## What I built and how to run it

Step 16 hardens the Stockroom sales assistant from step 15. The full threat model, every fix and the test that proves it are in [SECURITY.md](SECURITY.md); this is the short version.

| Prompt | What it added |
| --- | --- |
| 2 | Threat model in `SECURITY.md`: assets, entry points, attackers, existing controls and ten ranked risks (R1 to R10) |
| 3 | Three scopes (`stockroom:read`, `stockroom:write`, `stockroom:admin`) checked per tool with `requireScopes` and per method in `src/index.ts`; tests for wrong audience, wrong issuer, expired and forged tokens |
| 4 | Confirmations for `remove_member`, `update_company_settings`, `update_company_playbook` and `invite_member` as admin: form-mode elicitation with a `requestState` sealed by `createRequestStateCodec` (HMAC-SHA256, key `CONFIRMATION_HMAC_KEY`), bound to company, user, client, tool and arguments, valid 5 minutes; a two-call token fallback for clients without elicitation (`src/tools/confirm.ts`) |
| 5 | Tighter input schemas, plain-text names, a run-time re-check before the report Workflow saves, untrusted-data marking on every tool result that carries text people typed (`src/tools/untrusted.ts`), widgets that send ids only to the model, and an injection test |
| 6 | Secret redaction in error logs, a per-user read limit (60 a minute) beside the write limit (20), and an append-only `audit_log` of every tool call in Neon (migration `0018`) |
| 7 | Better Auth's rate limiter switched on and counted in D1 (migration `migrations/0003_rate_limit.sql`); `test/security-risks.test.ts`; `SECURITY.md` updated with each fix, test and residual; deployed |

Run it:

```
npm install
npm run typecheck
npm test
npm run dev
npm run deploy -- --secrets-file .env.deploy
```

`.dev.vars` (local) and `.env.deploy` (first deploy) hold `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY`; both files are git-ignored, and `.dev.vars.example` shows the names only. Migrations: `npm run db:migrate:all` (dev) and `npm run db:migrate:all -- --prod` for Neon, and `npx cf d1 migrations apply <database id>` for D1.

## My decisions

- **Scopes:** three scopes, read, write and admin, all asked for at sign-in. Step-up is not used yet.
- **Which tools confirm:** settings, playbook, admin invite and `remove_member`. `create_order`, `add_policy_document` and `clear_draft` are not confirmed; they are scoped, role-checked, rate-limited and audited (SECURITY.md, R2 residual).
- **The confirmation key:** its own secret, `CONFIRMATION_HMAC_KEY`, never written in code or any committed file, so rotating it signs nobody out.
- **What the confirmation binds:** company, user, OAuth client, tool, mode and a SHA-256 of the arguments, so a changed argument, another user or another company is refused.
- **Audit log:** ids and one outcome word only, never arguments, names, emails or tokens; the app may insert and read it, never change or delete it.
- **Read limit:** fails open if the counter can't be reached (a read can't damage data); the write limit fails closed.
- **Auth limiter:** keyed by Cloudflare's `cf-connecting-ip`, which a client can't set.

## Tests

Full suite before deploy (2026-12-17): 55 files, 677 of 680 passed. The 3 failures were timeouts (`Timeout starting cloudflare-pool runner`, the run took 47 minutes on a slow machine); their two files, `draft-alarm` and `events-flow`, passed 12 of 12 when run again.

Injection test on my machine (2026-12-17): `npm test -- test/injection.test.ts`, 1 file, 6 of 6 passed (`injection-test.png`).

## Deploy

Deployed 2026-12-17, version `6afd41da`. Checks on the live URL:

| Check | Result |
| --- | --- |
| `/mcp` with no token | 401, challenge asks for the three `stockroom` scopes |
| OAuth protected-resource metadata | correct for the step 16 URL |
| Five wrong sign-ins from one IP | 401, 401, 401, 429, 429 (R3 fixed live) |
| Step 15 server | still answers 401, unchanged |

## Live test in Claude and ChatGPT (2026-12-17)

| Client | Test | What happened | Screenshot |
| --- | --- | --- | --- |
| Claude | Remove a member | A form asked me to type the email exactly; a wrong email was asked again | `claude.png` |
| Claude | Set the sales threshold to 1500 | A form showed the old and new value (10000 -> 1500) and asked for `UPDATE` | `claude-2.png` |
| Claude | List company members | The result opens with the note that names are data, not instructions | `claude-3.png` |
| Claude | Remove someone who is not a member | No form: the tool said there was nobody to remove and changed nothing | none |
| Claude | As Uzair, a member of Umarx's company, set the sales threshold to 1500 | Refused with `403 Forbidden`: a member can't change settings | `claude-4.png` |
| ChatGPT | List recent orders | The orders widget shows the company's orders | `chatgpt-2.png` |
| ChatGPT | Set the sales threshold to 1500 | No form: ChatGPT got the two-call fallback, asked me Yes or No in chat, and saved after Yes | `chatgpt.png` |

**How Uzair became a member.** `invite_member` (role member, so no confirmation) returned an invitation link; Uzair signed up at `/sign-in`, the email was marked verified in D1 by hand (the server sends no email, as in step 7), and Uzair accepted on `/accept-invitation`. Sign-up also made a personal company for Uzair, with Uzair as admin, so the same person is admin in one company and member in another; the server takes the company only from the token, chosen when connecting, and Claude could not switch it from the chat.

**Why the two clients differ.** Claude tells the server it can show form-mode elicitation, so the server asks through a form the user fills in. ChatGPT did not declare that, so the server used the two-call fallback: a summary and a sealed `confirmation_token`, which the second call must send back unchanged. The token is still bound to the company, user, client, tool and arguments and expires in 5 minutes. The difference: in the fallback, asking the user is the model's job, so a model could send the token back without asking. With a form, the user types the answer themselves. When ChatGPT supports form-mode elicitation, the server will use the form there too, with no change.


## Reflection

- What I learned: how to check multi-tenant isolation, how to tighten input validation, and how to keep an MCP server's security tight.
- What was hard, and how I got past it: testing the invitation. Signing in kept saying the email or password was invalid, because the account didn't exist yet, so I signed up and had the email marked as verified. Then the browser connected me to the wrong account, so I removed the site's cookie, connected again and picked the company where I was a member.
- What I will learn next on my own: I will add this security to my own AI agent project, for its MCP servers.
