# Step 13 notes

Live URL: https://learn-mcp-step-13.fde-bootcamp.workers.dev/mcp (deployed 2026-12-12 UTC, version db742fe0)

## What this step adds

A yearly sales report built as a durable job on Cloudflare Workflows, inside the same Worker that serves `/mcp`, and published only after a second company admin approves it.

| Part | What it does |
| --- | --- |
| `start_sales_report` | Any member starts a report for 12 whole months (default: the 12 months ending last month). It records the report, starts the Workflow run and answers at once with a `run_id` |
| `get_report_status` | The step the run is on, any error, and once it is ready, the summary and totals. Only the signed-in user's own reports |
| `approve_report` | Company admins only, and never the person who started the report. It sends the approval event to the run |
| `SalesReportWorkflow` (`learn-mcp-step-13-sales-report`) | The Workflow class, bound as `SALES_REPORT` in `cloudflare.config.ts` |
| Migration 0015 | The `sales_reports` table, with row-level security like every business table |

## The steps of a run

The instance id is `org_<orgId>_run_<runId>`, so the company comes first, like every other name the server makes. The run's params carry the tenant envelope (company, user and request ID) from the verified token, never from tool input.

| Step | What it does | Why a retry is safe |
| --- | --- | --- |
| `check-starter` | Reads the starter's membership in D1 now | Only reads |
| `open-report` | Marks the report `running` | Only updates a row that is still `running` |
| `read-orders-page-N` | Reads up to 500 order lines per page, with a keyset cursor (at most 40 pages) | Only reads the same page again |
| `compute-totals` | Totals by month, product and customer, in cents | A pure function |
| `save-report` | Saves the totals and summary, status `awaiting_approval` | Only updates a row that is still `running` |
| `wait-for-approval` | `step.waitForEvent`, type `report-approved`, timeout 7 days | A wait is never retried |
| `check-approval` | Reads in D1, right before publishing, that the starter is still a member, the approver is still an admin, and the approver is not the starter | Only reads |
| `publish-report` | `published` with `approved_by`, or `refused` with the reason | Only updates a row that is still `awaiting_approval` |
| `expire-report` | Runs if nobody approves in 7 days: status `expired` | Same guard |

Every database step uses 5 retries, starting at 10 seconds and doubling, with a 1-minute timeout per attempt, and opens its own connection.

## What the instance does while it waits

- Nothing runs. The run uses no CPU, holds no database connection, and doesn't count toward the concurrency limit.
- It survives a redeploy. When the event arrives, `run()` starts again from the top, but finished steps don't run again: their saved results come back.
- An event sent before the run reaches the wait is kept until the wait asks for it.
- On Cloudflare the run showed `running` at first and `waiting` later. In the local test runtime it stays `running`, so the tests wait for the saved row instead.
- If 7 days pass, the wait throws, and the report ends as `expired`.

## Results in Claude and ChatGPT

| Run | Started by (Claude) | Own approval | Approved by (ChatGPT) | Steps | Result |
| --- | --- | --- | --- | --- | --- |
| `4601adb6` | Umarx | Refused: "a different company admin must approve it" | Alix | 8, each on the first attempt | published |
| `b03dfefb` | Umarx | | Alix | 8, each on the first attempt | published |

- Umarx's company was seeded with `npm run db:seed -- <org id> --prod` (17 customers, 16 products, 130 orders). The report was built in about 7 seconds, in one page of orders.
- Alix joined Umarx's company as an admin through `invite_member`, then picked Umarx's company when connecting in ChatGPT.
- On the first run, ChatGPT called `get_report_status` before approving. That tool only shows the user's own reports, so it answered "not found", and ChatGPT stopped. I changed the descriptions of `approve_report` and `get_report_status`, and the "not found" text, to say: to approve a colleague's report, call `approve_report` directly. The "not found" text is still the same whether the report doesn't exist or is a colleague's. After the redeploy, ChatGPT approved the second run with no extra instructions.

## Watching the runs with cf

```text
npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report
npx cf workflows instances get <instance-id> --workflow-name learn-mcp-step-13-sales-report
```

`list` shows each run's id and status. `get` shows each step in order, whether it succeeded, how many attempts it took and when it ended.

## Testing that a failed step is retried

`test/sales-report-workflow.test.ts` uses `introspectWorkflowInstance` and `mockStepError` to make `read-orders-page-1` fail twice and `save-report` fail once. The run still publishes, and the database holds one report with the right totals, so a retry never writes twice. I didn't add a way to make a step fail on the live server, because that would be a new switch an attacker could try to use.

## Limit of the four-eyes rule

The server tells accounts apart, not people. In my test, Umarx and Alix are both my accounts, and Umarx made Alix an admin before Alix approved. For a real client, sign-in through the company's SSO (one person, one account), and a rule that the approver was already an admin before the report started, would close this gap.

## Tests

| Prompt | Files | Result |
| --- | --- | --- |
| 1, copy of step 12 | Full suite | 460/460 pass (41 files) |
| 3, the Workflow | `sales-report-workflow`, `architecture` | 16/16 pass |
| 4, `start_sales_report` and `get_report_status` | `roles`, `report-tools`, `tenancy/tools`, `stateless`, `data-matrix`, `write-limit`, `sales-report-workflow`, `architecture` | 118/118 pass |
| 5, approval and `approve_report` | `sales-report-workflow`, `report-tools`, `tenancy/tools`, `stateless`, `write-limit`, `company-members`, `architecture` | 109/109 pass, after fixing 3 tests that waited for a `waiting` status the local runtime never shows |
| Description change | `report-tools`, `stateless`, `tenancy/tools` | 70/70 pass |
| End of step | Full suite | 492/492 pass (43 files, 828 s) |

The test output also prints some "uncaught exception" lines. Each comes from a test that makes something fail on purpose: a run started with params the Workflow refuses (a `ZodError`, to test that `get_report_status` shows a stopped run's error), the forced approval timeout (`WorkflowTimeoutError`), runs that a test never really created (`instance.not_found`, `Engine was never started`), and step 11's check that one user's state can't be read as another's.

The workflow tests cover: publish after a different admin approves, the approval timeout (`expired`), the starter removed before the run (`refused`), an admin approving their own report (`refused`), the approver demoted between approval and publish (`refused`, not published), and the starter removed between approval and publish (`refused`). The tenancy tests show another company's admin gets "not found" from both `get_report_status` and `approve_report`, and the run is never touched.

## Reflection

**What I learned.** I learned how to add a Workflow to my own Worker. I saw how the report is built: first the tool call, then the report reads the orders, works out the totals and saves them, and then it waits for an admin to approve it. If the approval comes too late, the run times out. A Workflow breaks the job into named steps, and it saves the work of each step. If a step fails, only that step is retried, so the job doesn't have to start again from the beginning.

**What was hard, and how I got past it.** In ChatGPT, my second admin asked to approve the report, but ChatGPT first checked it with `get_report_status`. That tool only shows your own reports, so it said "not found" and ChatGPT stopped without approving. I got past it by changing the tool descriptions, and the "not found" message, to say that to approve a colleague's report you call `approve_report` directly. After the redeploy, ChatGPT approved the next report with no extra instructions.
