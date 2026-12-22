# Release review rules (step 18)

Status: **approved by the owner on 2026-12-21.** Every release is reviewed against these rules before production is approved (`RELEASE.md`, section 2).

## How a review is done

- The reviewer reads the diff from the last production release to the commit being released (`git diff <last release>..<commit> -- step-18-deploy-and-test .github/workflows/step-18-tests.yml`), and the CI run of that commit.
- Each finding names the rule, the file and line, what is wrong, and a severity:

| Severity | Meaning | Effect on the release |
| --- | --- | --- |
| **Blocking** | Breaks a rule below that protects customers: data, money, access, secrets, or a claim that isn't true | Production is not approved until it is fixed and the affected checks rerun |
| **Important** | Wrong or risky, but no customer is harmed by this release | Fixed in this release, or written down with an owner and a date before approval |
| **Minor** | Style, wording, a comment | Fix when convenient |

- Each rule below says which findings are blocking by default. The reviewer may raise a severity, never lower a blocking one without the owner agreeing in writing in this file.
- Findings go in the review log at the end. After a fix, the affected checks are rerun and the evidence (`VERIFICATION.md`, `CHANGELOG.md`) is updated.

## Rule 1. It does what the approved plan says, and nothing else

- [ ] Every change is covered by `plan.md` (including approved revisions) or by the step prompt it belongs to.
- [ ] No change outside it: no new tool, binding, dependency, resource or permission that the plan doesn't name. **Blocking.**
- [ ] A needed departure is written in `plan.md` as a revision with its reason, and approved before it is built. Unapproved departure: **blocking.**
- [ ] No unrelated refactor mixed into the release. **Important.**

## Rule 2. Tenant isolation

- [ ] The company and user come only from the verified token (step 7 tenant module). No tool, resource or prompt takes a company or user id as input. **Blocking.**
- [ ] Every business query runs through the tenant helper, with row-level security (`app.tenant_id` set per transaction). **Blocking.**
- [ ] KV keys, Durable Object names and log fields are built with the tenant helpers (`org:<orgId>:...`). **Blocking.**
- [ ] Queue messages, Workflow runs and events carry the tenant envelope, and the handler re-checks membership and role before each write. **Blocking.**
- [ ] Caller-dependent list or read results use `cacheScope: "private"`. **Blocking.**
- [ ] The cross-tenant suite passed in CI for this commit. Failure: **blocking.**
- [ ] Staging and production share no resource (D1, KV, queues, Workflow, Hyperdrive, Neon branch), checked in both builds' `worker.config.json`. **Blocking.**

## Rule 3. Permissions

- [ ] Admin-only tools still check the role against the database on every call. **Blocking.**
- [ ] Destructive or power-granting tools still require a sealed confirmation (step 16), with the two-call fallback. **Blocking.**
- [ ] `approve_report` still refuses the user who started the report (four-eyes). **Blocking.**
- [ ] The CI token, environments and required reviewers are unchanged, or the change is in the plan. **Important.**

## Rule 4. Secrets

- [ ] No secret, token, password or connection string in any committed file, including examples and tests (placeholders only). **Blocking.**
- [ ] Code reads secrets only through `src/secrets.ts` (ARCHITECTURE.md). **Blocking.**
- [ ] No secret, argument or row data in a log line or span. **Blocking.**
- [ ] New secrets are declared with `bindings.secret()` and set per environment, never in CI. **Important.**

## Rule 5. ARCHITECTURE.md

- [ ] `bash scripts/check-architecture.sh` passes. **Blocking.**
- [ ] A rule and the code it governs are not changed in the same release. **Blocking.**
- [ ] A change the script can't see (for example a new folder) still follows the written rules. **Important.**

## Rule 6. Tool schemas, descriptions and annotations

- [ ] Every input and output is a Zod 4 `z.object`, with tight limits (required fields, enums, lengths). Loosened schema: **important**; a schema that now accepts a company or user id: **blocking.**
- [ ] `readOnlyHint` and `destructiveHint` match what the tool does. A write marked read-only: **blocking.**
- [ ] A renamed or removed tool, or a changed result field, is a major version with a deprecation period (`RELEASE.md`, section 1). Unannounced: **blocking.**
- [ ] Descriptions are clear for the model and still tell the tools apart; a change to them is followed by the eval set check (`test/eval-set.test.ts`) and the eval gate. **Important.**
- [ ] The eval set and the tool count tests are updated with any tool change. **Important.**

## Rule 7. VERIFICATION.md matches the release

- [ ] `VERIFICATION.md` names the commit being released (short hash) and today's date. A different commit: **blocking.**
- [ ] Levels 3 (browser) and 4 (oracle) were rerun on staging for this commit and all pass, or each failure is fixed and rerun. **Blocking.**
- [ ] "What this does not prove" is honest about what wasn't checked. **Important.**

## Review log

| Date | Commit | Rule | File and line | Finding | Severity | Status |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-22 | ce32c78 | 1 | `plan.md` | Verification work and new Neon projects depart from the plan: written as Revision 1, approved; the move to new Neon projects followed the quota, with your OK | Important | Resolved |
| 2026-12-22 | ce32c78 | 2, 4 | all | No `src/` change since the release; cross-tenant oracle case and suite pass; no secret in any new file (examples use placeholders); Hyperdrive bodies with passwords deleted after use | None | Pass |
| 2026-12-22 | ce32c78 | 5 | `scripts/check-architecture.sh` | Passes; `verification/` sits outside `src/` and imports only Zod | None | Pass |
| 2026-12-22 | ce32c78 | 6 | tools | No tool, schema or annotation changed | None | Pass |
| 2026-12-22 | ce32c78 | 7 | `VERIFICATION.md` | First run: levels 3 and 4 not run (Neon quota): blocking. Rerun after the move: browser check pass, oracle 6 of 6 | Blocking | Resolved |
