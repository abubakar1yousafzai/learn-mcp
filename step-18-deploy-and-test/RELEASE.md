# Release checklist (step 18)

Every production release of `learn-mcp-step-18` follows this list, in order. A release is one commit on `main`, built once by CI and deployed to staging, then to production with the same build (`cf deploy --prebuilt`).

Status: in use since 2026-12-22. The release gate in section 3 passed for `ce32c78` on 2026-12-22 (`VERIFICATION.md`), after a Neon quota delay.

## 1. Version and changelog

- [ ] Pick the version with [semantic versioning](https://semver.org/): **major** when a tool is removed or renamed, or a field in a tool result changes meaning; **minor** when a tool, field or widget is added; **patch** for a fix with no change to tool names, schemas or results.
- [ ] Set `"version"` in `package.json` to it.
- [ ] Add an entry to the top of `CHANGELOG.md`: version, date, the commit, and what changed for a user of Claude or ChatGPT (tools, widgets, skills), not only for the code.
- [ ] A breaking change keeps the old tool or field for at least one release, marked deprecated in its description, and the changelog says when it goes (practice question 6).
- [ ] A database migration is **expand first**: add columns or tables in this release, remove old ones only in a later release, so the previous version still works if you roll back (practice question 15).

## 2. Before the merge

- [ ] CI is green on the branch: architecture, type check, all tests, the retrieval set, both builds.
- [ ] `REVIEW.md` review done for this commit, with no **blocking** finding open.

## 3. Release gate on staging (after the merge, before approving production)

CI deploys the commit to staging (`deploy-staging`), then runs the eval gate (`evals`).

- [ ] **Eval gate.** The `evals` job passed. Without an API key it reports "API eval not run": then the manual pass on staging is recorded in `evals/results.md` for this commit.
- [ ] **Cross-tenant suite** passed in CI for this commit (checklist: "the cross-tenant suite passes against staging before each production release").
- [ ] **Oracle comparison (level 4)** rerun on staging: every case in `verification/oracle.md` matches, by the rule written there, in the tool result and in the widget ([agentic-app-verification](../docs/agentic-app-verification.md)).
- [ ] **Browser check (level 3)** rerun on staging: the widget prompts, as the staging test users, with what the browser saw recorded (figures, console errors, screenshots in `verification/browser/`).
- [ ] **`VERIFICATION.md`** names this commit's short hash, today's date and the results above, including what failed and what was changed.
- [ ] Every database migration in this release ran on staging first (`npm run db:migrate:all -- --staging`), then on production (`-- --prod`) **before** production is approved.

## 4. Approve production

- [ ] Only now: in GitHub, **Review deployments**, `production`, **Approve and deploy**.
- [ ] Note the new Version ID from the `deploy-production` log in `CHANGELOG.md`.

## 5. Gradual rollout (for a risky release)

For a release that changes how a tool behaves, deploy the new version to a share of traffic first, using [gradual deployments](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/), for example 10 percent, then 50, then 100, watching section 6 at each stage.

- Each MCP request is independent (stateless server), so two versions serving at once is safe for tool calls. **Inferred:** a Durable Object runs one version at a time, so check the docs' notes on Durable Objects before a gradual rollout that changes `UserState`.
- The split is a deployment with two versions, for example 10 percent new and 90 percent old: `npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<new>","percentage":10},{"version_id":"<old>","percentage":90}]'`, then 50/50, then 100. The same command with one version at 100 is a rollback (section 7). On Windows, Claude runs it through Node so the JSON is not broken by quoting.

## 6. Watch after each release (first 30 minutes, then the next day)

Where to read each one is in `OBSERVABILITY.md` (Workers & Pages, `learn-mcp-step-18`, Observability).

| Watch | Healthy | Act if |
| --- | --- | --- |
| `tool_call` lines, `outcome` | Mostly `ok`, the usual few `tool_error` | Errors rise for any tool, or a tool that was fine now fails |
| `tool_call`, `errorType` | No new type | `storage_error` or `internal_error` appears |
| `mcp_request` status | 200s, 401 for unsigned requests | 500s |
| Traces, time per tool | Close to before (list_orders about 1 to 1.5 s) | Clearly slower; open a trace, find the slow span (`db HYPERDRIVE`, `DO subrequest`) |
| `db_connection_error` | Only the known cron "socket closed" line | Any other |
| Queues | `-dlq` queues empty | Messages in a dead-letter queue |
| Workflow `learn-mcp-step-18-sales-report` | Runs complete | Runs failing or stuck |
| A quick smoke | `/mcp` 401 without a token; one tool in Claude | Anything else |

## 7. Roll back

Roll back first, fix second (practice question 3).

- [ ] Dashboard: Workers & Pages, `learn-mcp-step-18`, **Deployments**, pick the last good version, **Rollback**, write the reason ([rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)). Or ask Claude to run `npx cf workers deployments list --worker learn-mcp-step-18` (the newest deployment is first; the one below it is the last good version) and then `npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<last good>","percentage":100}]'`.
- [ ] What a rollback does **not** undo: database migrations (Neon, D1), KV entries, queue messages already sent, secrets. That is why migrations are expand first.
- [ ] Watch section 6 again for the rolled-back version.
- [ ] Record it in `CHANGELOG.md`: version rolled back from and to, time, reason.
- [ ] Then fix through the normal path (branch, CI, staging, review, approval).

## Practice rollback log

| Date | Environment | From version | To version | Time to roll back | Checked after | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-22 | staging (`learn-mcp-step-18-staging`) | `7ca62229` (CI `ce32c78`) | `c7ec5ab8` (CI `8c24234`) | 6 s (11:12:08 to 11:12:14 UTC) | `/mcp` 401 without a token; protected resource names the staging URL; deployments list shows `c7ec5ab8` at 100% | Then rolled forward to `7ca62229` in 3 s and checked the same way. Tool calls were not checked: Neon's quota was reached that day. Production not touched |
