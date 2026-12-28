# Observability: where to look when something breaks

Stockroom Inventory writes one structured JSON log line per request and per tool call, logs every change the approval Workflow makes, and traces every request, with custom spans around each tool call, the database and the Workflow. This page says what each signal is, where to read it, and which one to open first.

## Where everything is

| Signal | Where to read it | Kept for |
| --- | --- | --- |
| Log lines (JSON) | Cloudflare dashboard, **Workers & Pages**, the Worker (`learn-mcp-step-21` or `learn-mcp-step-21-staging`), **Observability**, Logs. Live: ask Claude to run `npx cf observability tail --worker <name>` | Workers Logs retention |
| Traces | The same page, Traces. Open one from a log line's `traceId` | Seven days |
| Audit log | `audit_log` table in Neon, one row per tool call and per Workflow change | Until deleted |
| Approval runs | Dashboard, **Workflows**, `learn-mcp-step-21-po-approval` (or `-staging-po-approval`): each run's steps, waits, retries and errors. A run's id is `org_<orgId>_run_po-<n>`, also saved on the order (`workflow_id`) | Workflow retention |
| Database health | Neon console, project stockroom-inventory, branch `step-21` or `step-21-staging` | Neon's own |

Logs and traces are on in `cloudflare.config.ts` for every environment (sampling rate 1). Lower the rates when traffic grows. Dev runs only on your laptop (`npm run dev`, branch `step-21-dev`): its logs are in that terminal.

## The two lines every call writes

**`mcp_request`**: one per request to `/mcp` (`src/index.ts`): `requestId`, `traceId`, `orgId`, `userId`, `role`, `tier`, `database`, `method`, `tool`, `status`, `ms`.

**`tool_call`**: one per call that reached the tool (`src/observability/tool-log.ts`, written by the audit wrapper, so no tool can skip it). A failed call goes to the error stream.

| Field | Meaning |
| --- | --- |
| `tool`, `requestId`, `traceId` | Which call, and the ids that lead to its request line and trace |
| `orgId`, `userId`, `role`, `tier` | Who, as ids and one-word labels |
| `durationMs` | How long the tool's own work took |
| `result` | `ok`, `error`, `refused`, `rate_limited` or `confirmation_asked` (the same word as the audit log) |
| `errorType` | `null`, or `storage` (Neon), `state` (the UserState object), `embedding` (Workers AI), `forbidden`, `rate_limited`, `refused`, `tool_error`, or a thrown error's class name |

## Approval Workflow lines

Every line carries `orgId`, `userId` (who started the run), `requestId` and `po_number`.

| Event | When |
| --- | --- |
| `po_sent` | The run marked an approved order sent, after re-checking the approver (`approverUserId`) |
| `po_approval_withdrawn` | The approver was no longer a manager (`reason: demoted`) or member (`removed`); the order is back to submitted |
| `po_overdue` | A sent order passed its expected date and was marked overdue |
| `po_approval_ended` | The run ended: rejected, cancelled, received, timed out or out of checks (`reason`) |
| `po_approval_start_failed`, `po_approval_event_failed` | A tool could not start or nudge the run (the order change itself was saved) |

## Spans in a trace

| Span | Around | Attributes |
| --- | --- | --- |
| `tool <name>` | The whole tool call | `mcp.tool`, `stockroom.request_id`, `stockroom.tier` |
| `db HYPERDRIVE` | One Neon connection, from connect to close | `db.system`, `db.binding` |
| `db connect` | Just the connection to Hyperdrive and Neon | `db.binding` |
| `workflow start` / `workflow nudge` | A call to the PO_APPROVAL binding from a tool | `workflow.op`, `stockroom.run_id` (`po-<n>`) |

A failed span has status `error` and an `error.type` attribute.

## When something breaks

| What the user saw | Look first | Then |
| --- | --- | --- |
| "The database could not be reached" | `tool_call` with `errorType = storage`, and `tool_storage_error` for the code | A long `db connect` span means Hyperdrive or Neon was hard to reach; `db_connection_error` means the connection dropped |
| A call is slow | `mcp_request` `ms`, then its trace | The longest span is the cause |
| "403 Forbidden" or "not a member" | `tool_call` with `errorType = forbidden`, or `mcp_refused` | `role` on the line is the role read on that request |
| Sign-in works but every call fails | `tenant_resolve_error` | The server couldn't read the company's placement, so it failed closed |
| "Too many calls" (429) | `read_rate_limited`, `write_rate_limited`, `method_rate_limited` | If the counter can't be reached, reads pass (`read_limit_unavailable`) and writes stop |
| An approved order is never marked sent | `po_approval_event_failed` or `po_approval_start_failed` for its `po_number`, then `po_approval_withdrawn` | Open the run in the Workflows dashboard. No run: approving again starts one |
| An order is late but not marked overdue | The run's `read-delivery-N` steps | It is checked every `po_reminder_days`, so marking can lag by that many days. It is listed as late either way |
| Search says nothing matched | `tool_call` for `find_products` or `search_return_rules` with `errorType = embedding` | Workers AI failed; otherwise it abstained on purpose (below the threshold) |
| A gap in the audit log | `audit_write_failed` | The call worked; the line holds what the row would have |
| A confirmation keeps being refused | `confirmation_refused` | The sealed state was for another user, tool or arguments, or expired |

To follow one call: find its `tool_call` line, filter on its `requestId`, then open its `traceId`.

## What never goes in a log line or a span

- Tool arguments and results, rows, SQL values, product, supplier or company names, notes
- Names and email addresses: people are ids only
- Tokens, confirmation tokens, connection strings, API keys
- Database error messages, which can quote values: only the code and names (`src/db/log-error.ts`)

## Tests that check this

- `test/observability.test.ts`: one `tool_call` line per call, its fields, the error type, no token, email or argument in any line, the span helper
- `test/log-safety.test.ts`: database errors logged without values
- `test/audit-and-limits.test.ts`: an audit row for every call, no secret in logs or results
- `test/approval-workflow.test.ts`: an audit row for every Workflow change
