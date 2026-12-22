# Step 18 notes: deploy and test

Live server: https://learn-mcp-step-18.fde-bootcamp-1-2.workers.dev/mcp
Staging: https://learn-mcp-step-18-staging.fde-bootcamp-1-2.workers.dev/mcp

## What I built and how to run it

Step 18 takes the step 17 server live with three environments in one `cloudflare.config.ts`:

| Environment | Where | Resources |
| --- | --- | --- |
| dev | my laptop (`npm run dev`) | local D1, KV and queues; Neon `step-18-dev` |
| staging | `learn-mcp-step-18-staging` | its own D1, KV, 4 queues, Workflow, Durable Object, 2 Hyperdrive configs; Neon `step-18-staging`; test users only |
| production | `learn-mcp-step-18` | its own set of the same; Neon `step-18` |

- CI (`.github/workflows/step-18-tests.yml`): every push runs the architecture check, type check and tests. On `main` it builds once per mode, deploys that build to staging (`cf deploy --prebuilt`), runs the eval gate, then waits for my approval in the `production` environment before deploying the same build to production.
- Commands: `npm run deploy:staging`, `npm run deploy:production`, `npm run db:migrate:all -- --staging` (or `--prod`), `npm run verify:oracle`.
- Release documents: `plan.md` (approved plan and Revision 1), `TEST-PLAN.md` (manual cross-client test), `RELEASE.md` (release checklist and rollback log), `REVIEW.md` (review rules), `CHANGELOG.md`, `VERIFICATION.md` and `verification/`.

## My decisions

- Dev stays local only, so it needs no deployed Worker or Hyperdrive config.
- Staging gets fresh test users and companies, never a copy of production sign-in data. Production keeps the sign-in data of steps 16 and 17.
- Production stays on `workers.dev`: a custom domain needs a domain I own, which costs money.
- I deleted step 14's two Hyperdrive configs to stay inside the free limit of 10.
- No paid Anthropic API key: the eval gate reports "not run" in CI, and the manual pass in Claude and ChatGPT stands in for it.
- I put the required reviewers on `production`, not `staging`, after the first production job ran without asking me.
- The CI token's secret had another name; I renamed the secret instead of changing the workflow.
- For the oracle I kept six cases (one of each kind the guide asks for) and dropped four. I kept the month-end case even though that day has no orders.

## Cross-client test

`TEST-PLAN.md`, on production, 2026-12-21: claude.ai 28 of 28 (Company A), ChatGPT 28 of 28 (Company B), tenant isolation section passed (Company B saw none of Company A's data). Claude Desktop not run. Screenshots: `claude.png`, `chatgpt.png`.

## Verification and the release gate

- Levels 1 and 2 pass (CI: 744 tests and the retrieval set).
- Level 3 (browser check with Claude in Chrome on staging): the orders table and sales chart showed the same figures as my oracle, with no console errors. Screenshots in `verification/browser/`.
- Level 4 (oracle comparison on staging): 6 of 6 cases match, including the cross-tenant case.
- On 2026-12-22 both Neon projects reached their monthly compute quota. I made new shared and enterprise projects, migrated and seeded them, and pointed the same Hyperdrive configs at them, then reran the checks. Details in `VERIFICATION.md`.
- `REVIEW.md` review of the release: no blocking finding left open (log at the end of `REVIEW.md`).
- Practice rollback done on staging: back one version in 6 seconds and forward again (`RELEASE.md`).


## Reflection

- What I learned: how CD is added to CI, and why we go to staging before production: we test the release on staging first, and I now know what has to be done there before anything goes to production.
- What was hard, and how I got past it: preparing the release. While I was working out the oracle answers in SQL, all my Neon projects reached their limit. I made new projects for both the shared and the enterprise databases, and with Claude ran the migrations again, set all the connection secrets again and reconnected every Hyperdrive config.
