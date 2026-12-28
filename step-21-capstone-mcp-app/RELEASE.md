# Release checklist: Stockroom Inventory

Every production release of `learn-mcp-step-21` follows this list, in order. A release is one commit on `main`, built once per environment by CI (`.github/workflows/step-21-tests.yml`), deployed to staging, then to production with the production build of the same commit (`cf deploy --prebuilt`).

| Environment | Worker | URL | D1 | Neon branch |
| --- | --- | --- | --- | --- |
| Staging | `learn-mcp-step-21-staging` | https://learn-mcp-step-21-staging.stockroom-inventory-6aa.workers.dev/mcp | `learn-mcp-step-21-staging-auth` | `step-21-staging` |
| Production | `learn-mcp-step-21` | https://learn-mcp-step-21.stockroom-inventory-6aa.workers.dev/mcp | `learn-mcp-step-21-auth` | `step-21` |

Staging holds only test companies and test users, seeded with the sample sets. Never customer data.

## 1. Before the merge

- [ ] CI is green on the branch: architecture, type check, every test (the cross-tenant suite included), the retrieval set, both builds.
- [ ] A database migration is **expand first**: add tables or columns now, remove old ones only in a later release, so a rollback still works.
- [ ] A tool that is renamed or removed keeps its old name for one release, marked deprecated in its description.

## 2. Release gate on staging (after the merge, before approving production)

CI deploys the commit to staging (`deploy-staging`).

- [ ] Migrations ran on staging first: `npm run db:migrate -- --staging`.
- [ ] **Smoke:** `/mcp` answers 401 without a token, and the protected-resource document names the staging URL.
- [ ] **Screen-choice eval:** the 25 prompts in `evals/screen-choice.json`, run in claude.ai, Claude Desktop and ChatGPT against staging, results in NOTES.md ("Evaluation results"), no drop from the last release.
- [ ] **Browser check (level 3)** and **oracle comparison (level 4)** rerun on staging, recorded in `VERIFICATION.md` with this commit's short hash and the date ([agentic-app-verification](../docs/agentic-app-verification.md)).

## 3. Approve production

- [ ] Migrations on production: `npm run db:migrate -- --prod`, **before** approving.
- [ ] GitHub, the run, **Review deployments**, `production`, **Approve and deploy**.
- [ ] Note the Version ID from the `deploy-production` log.

## 4. Watch after each release (first 30 minutes, then the next day)

Where to read each one: `OBSERVABILITY.md`.

| Watch | Healthy | Act if |
| --- | --- | --- |
| `tool_call` `result` | Mostly `ok`, the usual few `tool_error` | Errors rise for any tool |
| `tool_call` `errorType` | No new type | `storage` or a thrown error's class appears |
| `mcp_request` status | 200s, 401 for unsigned requests | 500s |
| Approval runs (`learn-mcp-step-21-po-approval`) | Runs waiting or complete; `po_sent` after each approval | Runs errored; `po_approval_start_failed` or `_event_failed` lines |
| Traces | Close to before | A slow `db connect` or `workflow` span |

## 5. Roll back

Roll back first, fix second.

- [ ] Dashboard: Workers & Pages, the Worker, **Deployments**, the last good version, **Rollback**, with the reason ([rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)). Or ask Claude to run `npx cf workers deployments list --worker learn-mcp-step-21` and then roll back to the version below the newest.
- [ ] What a rollback does **not** undo: Neon and D1 migrations, orders already changed, Workflow runs already started (they keep going; check them in the Workflows dashboard), secrets. That is why migrations are expand first.
- [ ] Watch section 4 again.
- [ ] Record it below, then fix through the normal path (branch, CI, staging, approval).

## Rollback log

| Date | Environment | From version | To version | Time to roll back | Checked after | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| | | | | | | |
