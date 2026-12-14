# Step 14 notes: long-running work with Tasks

Live URL: https://learn-mcp-step-14.fde-bootcamp-1-2.workers.dev/mcp (deployed 2026-12-13 UTC, version 869883f8)

Step 14 runs on a second Cloudflare account (FDE-Bootcamp-1.2). The first account had reached the Workers Free limit of 10 D1 databases, and the earlier steps' databases must stay until they are graded. The step's sign-in data (users, companies, members) was copied from step 13, so company IDs still match the business data in Neon. The enterprise company's database is a new Neon project, because the first one had reached Neon Free's 10 branches.

## What I built

- `generate_sales_report`: the step 13 sales report, served as an MCP task (`io.modelcontextprotocol/tasks`). A client that declares the Tasks extension gets a task handle at once. The task ID is the Workflow run's ID. A client that doesn't declare it gets the plain `run_id` answer, the same as `start_sales_report`.
- `tasks/get`: reads the run from Neon (company and user from the token), then from Workflows. The statuses map as follows:

  | Report status | Task status |
  | --- | --- |
  | running | working, with "Reading orders: page 3 of 6" |
  | awaiting_confirmation | input_required, with a form |
  | awaiting_approval or published | completed, with the report as the result |
  | refused, expired or failed | completed, with isError |
  | cancelled | cancelled, with the reason |

- `tasks/cancel`: marks the report cancelled in Neon first, then terminates the Workflow instance.
- `tasks/update`: answers the size confirmation.
- A report over 12 months (`months`, 1 to 36) asks the user to confirm its size first. With Tasks, the task moves to `input_required` with an elicitation form, and the Workflow waits with `step.waitForEvent` (1 hour). Before it acts on the answer, it checks in D1 that the answer is from the starter and that the starter is still a member. Without Tasks, it works in two calls: the first returns the size, and the second needs `confirm_size: true`.
- The TaskStatus widget (`ui://stockroom/task-status.html`) shows the report's progress, then the finished report. A widget can call tools but not `tasks/*`, so it polls `get_report_status` with the same ID.
- `start_sales_report` and `get_report_status` are unchanged, as the fallback for clients without Tasks.
- Migration 0016 adds the `awaiting_confirmation` and `cancelled` statuses, and the `expected_lines` and `expected_orders` columns for progress. It is applied to the dev and production branches of both databases.

## Two things the SDK does that I had to find

`@modelcontextprotocol/server` 2.4.0 has no Tasks helper, so the server registers `tasks/get`, `tasks/cancel` and `tasks/update` itself.

- The client's capabilities are not in `ctx.mcpReq._meta`. The SDK lifts them into `ctx.mcpReq.envelope`.
- `tasks/update`'s `inputResponses` are not in the params. The SDK lifts them into `ctx.mcpReq.inputResponses`.

## Tests

Full suite: 527/527 pass (45 files, run in four parts on 2026-12-13).

- Tenant isolation: another company's task ID gets the same "not found" from `tasks/get`, `tasks/cancel` and `tasks/update` as an ID that never existed. This holds in both directions, between the shared tier and the dedicated database (`test/tenancy/tools.test.ts`). A colleague in the same company is refused too, and their failed cancel leaves the run alive (`test/tasks.test.ts`, `test/task-lifecycle.test.ts`).
- Cancel: cancelling the starter's open task makes the Workflow instance `terminated`. A finished task can't be cancelled (`test/task-lifecycle.test.ts`).
- Authority at run time: a user is removed while their task waits in `input_required`. The answer that arrives later is refused, and the task is cancelled with "the person who started this report is no longer a member of the company" (`test/task-lifecycle.test.ts`).

## Client support

What I saw on 2026-12-14: neither Claude nor ChatGPT declared the Tasks extension (`io.modelcontextprotocol/tasks`) on its requests. So the server never sent them a task. Both got the fallback: `generate_sales_report` answers with a `run_id`, the model follows it with `get_report_status`, and a report over 12 months is confirmed in two calls. Both clients rendered the TaskStatus widget (MCP Apps).

The task path (task handle, `tasks/get`, the `input_required` form, `tasks/update`, `tasks/cancel`) is proven by the tests instead: `test/tasks.test.ts`, `test/task-lifecycle.test.ts` and `test/tenancy/tools.test.ts`. It needs no change when a client starts declaring the extension.

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) as I read it on ____ (date):

- Claude (claude.ai / Desktop), Tasks: ____ · MCP Apps: ____
- ChatGPT, Tasks: ____ · MCP Apps: ____

## Client test plan and results

Connector: https://learn-mcp-step-14.fde-bootcamp-1-2.workers.dev/mcp, signed in with my step 13 account. In Claude I chose Umarx's company (130 orders from Dec 2025 to Nov 2026). In ChatGPT I chose Alix's company, which has no orders, so its reports are all zeros. That also shows one company's report never includes another company's orders.

| # | What I did | What should happen | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| 1 | "Generate a sales report for the 12 months up to November 2026." | The TaskStatus card shows progress, then the report, "Ready · awaiting approval". | Pass. The card showed progress, then 130 orders with revenue, best month, and top products and customers. | Pass. The card showed the report, all zeros (Alix's company has no orders), awaiting approval. |
| 2 | "How is the sales report going?" | Without Tasks, the model calls `get_report_status`. | Pass. | Not run. |
| 3 | "Show me the finished report." | The same totals as the card. | Pass. | Not run. |
| 4 | "Generate a sales report for the 24 months up to November 2026." | Without Tasks, nothing starts, and the model asks first. | Pass. Nothing was built. Claude asked in chat: 24 months, about 130 orders. | Pass. Nothing was built. ChatGPT showed two buttons of its own, "Generate report" and "Cancel" (its own UI, not the Tasks form). |
| 5 | Say yes | The report is built for 24 months. | Pass. I typed "Yes, build it." The card showed the 24-month report. | Pass. I clicked "Generate report", and the report was built. |
| 6 | A 24-month report to October 2026, then "Cancel that report." | Without Tasks there is no task to cancel: not saying yes is the cancel. | Pass. Claude said the report was never built, so there was nothing to cancel. | Not run. |
| 7 | Decline the Tasks form | Cancelled with "you chose not to build this report". | Not possible: no form without Tasks. Covered by `test/task-lifecycle.test.ts`. | Not possible, as in Claude. |
| 8 | `cf workflows instances list --workflow-name learn-mcp-step-14-sales-report` | Finished runs are `waiting` (for an admin's approval). | Pass. Two runs, both `waiting`. The cancelled request has no run, because none was started. No run is `terminated`, because no client called `tasks/cancel` (the tests prove a cancel terminates the run). | Not run. |

"Awaiting approval" comes from step 13: a built report waits up to 7 days for a different company admin to approve it with `approve_report`. Alix's company has one member, so its reports will expire. For step 14, the task is complete once the report is built.

Screenshots: `claude.png`, `claude-2.png`, `claude-3.png`, `chatgpt.png`, `chatgpt-2.png` and `chatgpt-3.png`.

## Reflection

**What I learned.** Before this step, my server's long work was followed through tools with a run ID: start the report, then keep calling a status tool with that run ID. In this step I learned that a task ID lets Claude ask the server itself with `tasks/get`, without a tool of mine in between. I also saw that when Tasks isn't available, Claude can still use the run ID with the tools, so the same work keeps going either way.

**What was hard, and how I got past it.**

**What I will learn next on my own.**
