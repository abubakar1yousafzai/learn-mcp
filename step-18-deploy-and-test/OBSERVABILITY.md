# Observability: where to look when something breaks

This server writes one structured JSON log line per request and per tool call. It traces every request, with custom spans around the database, the queues and the Workflow. This page says what each signal is, where to read it, and which one to open first for each kind of failure.

## Where everything is

| Signal | Where to read it | Kept for |
| --- | --- | --- |
| Log lines (JSON) | Cloudflare dashboard, **Workers & Pages**, `learn-mcp-step-18`, **Observability**, Logs. Live: ask Claude to run `npx cf observability tail --worker learn-mcp-step-18` | Workers Logs retention |
| Traces | The same **Observability** page, Traces. Open one from a log line's trace id | Seven days |
| Audit log | `audit_log` table in each company's own Neon database (step 16), one row per tool call | Until deleted |
| Queue backlog and dead letters | Dashboard, **Queues**: `learn-mcp-step-18-order-imports`, `-events` and their `-dlq` queues | Queue retention |
| Report runs | Dashboard, **Workflows**, `learn-mcp-step-18-sales-report`: each run's steps, retries and errors | Workflow retention |
| Database health | Neon console, branch `step-18` (shared) and the enterprise project's `step-18` branch: monitoring, active connections | Neon's own |

Logs and traces are switched on in `cloudflare.config.ts` (`observability.logs` and `observability.traces`, both with a sampling rate of 1, so every request is kept). Lower the rates when traffic grows, because stored logs and traces count toward the account's observability usage.

### Environments (step 18)

The table above names production. Staging has the same signals under its own names, so first check which environment you are looking at:

| | Production | Staging |
| --- | --- | --- |
| Worker (logs, traces, tail) | `learn-mcp-step-18` | `learn-mcp-step-18-staging` |
| Queues | `learn-mcp-step-18-order-imports`, `-events` and their `-dlq` | `learn-mcp-step-18-staging-order-imports`, `-events` and their `-dlq` |
| Workflow | `learn-mcp-step-18-sales-report` | `learn-mcp-step-18-staging-sales-report` |
| Neon branches | `step-18` (shared and enterprise) | `step-18-staging` (shared and enterprise) |
| Sign-in (D1) | `learn-mcp-step-18-auth` | `learn-mcp-step-18-staging-auth` |

Dev runs only on your laptop (`npm run dev`): its logs are in that terminal, and it uses the `step-18-dev` branches.

## The two lines every call writes

**`mcp_request`**: one per request to `/mcp` (src/index.ts).

| Field | Meaning |
| --- | --- |
| `requestId` | Made fresh for the request. Every other line of the same request carries it |
| `traceId` | The request's trace, to open it in the dashboard |
| `orgId`, `userId`, `role`, `tier`, `database` | Who called and which database their queries went to, from the verified token |
| `method`, `tool` | The JSON-RPC method, and the tool name for `tools/call` |
| `status`, `ms` | HTTP status and total time |

**`tool_call`**: one per tool call that reached the tool (src/observability/tool-log.ts, written by the audit wrapper in src/audit/audit.ts, so no tool can skip it). A failed call is written to the error stream, so the dashboard can filter on level.

| Field | Meaning |
| --- | --- |
| `tool`, `requestId`, `traceId` | Which call, and the ids that lead to its `mcp_request` line and its trace |
| `orgId`, `userId`, `role`, `tier` | Who, as ids and one-word labels |
| `durationMs` | How long the tool's own work took |
| `result` | `ok`, `error`, `refused`, `rate_limited` or `confirmation_asked` (the same word as the audit log's `outcome`) |
| `errorType` | `null` when it worked. Otherwise `storage` (Neon), `state` (the UserState Durable Object), `embedding` (Workers AI), `forbidden` (a member calling an admin tool), `rate_limited`, `refused`, `tool_error` (a clear error the tool chose, such as "no such order"), or the class name of an error the tool threw |

A call that fails its input schema never reaches the tool, so it has no `tool_call` line. Its `mcp_request` line still shows it.

## Spans in a trace

Each request's trace has the platform's own spans (the fetch, KV, Durable Object and queue calls). Our custom spans nest under them (src/observability/span.ts):

| Span | Around | Attributes |
| --- | --- | --- |
| `tool <name>` | The whole tool call | `mcp.tool`, `stockroom.request_id`, `stockroom.tier` |
| `db <binding>` | One Neon connection, from connect to close | `db.system`, `db.binding` (`HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE_1`) |
| `db connect` | Just the connection to Hyperdrive and Neon | `db.binding` |
| `queue send ORDER_IMPORTS` / `queue send EVENTS` | A send to a queue | `messaging.destination`, `messaging.batch.message_count` |
| `queue consume <queue>` | One batch in the consumer | `messaging.destination`, `messaging.batch.message_count` |
| `workflow create` / `status` / `approve` / `confirm` / `terminate` | A call to the SALES_REPORT Workflow binding | `workflow.op`, `stockroom.run_id` |

A failed span has status `error` and an `error.type` attribute (the error's class name).

## When something breaks

Start from what the user saw. Then follow the row.

| What the user saw | Look first | Then |
| --- | --- | --- |
| "The sales database could not be reached" | `tool_call` lines with `errorType = storage`, and `tool_storage_error` for the error code | Open the trace: a long `db connect` span means Hyperdrive or Neon was hard to reach; `db_connection_error` lines mean the connection dropped. Check the Neon console and Hyperdrive |
| A call is slow | The `mcp_request` line's `ms`, then its trace | The longest span is the cause: `db connect` (reaching Neon), `db <binding>` (the query itself), a `queue send` or a `workflow` call |
| "403 Forbidden" or "not a member" | `tool_call` with `errorType = forbidden`, or `mcp_refused` | `role` on the line shows the role read from the database on that request. A removed member gets `mcp_refused` |
| Sign-in works but every call fails | `tenant_resolve_error` | The server could not look up which database the company uses, so no tool runs (it fails closed). Check the `tenants` table and the Hyperdrive bindings |
| "Too many calls" (429) | `read_rate_limited`, `write_rate_limited`, `method_rate_limited` | The UserState Durable Object counts per user. If the counter can't be reached, reads go through (`read_limit_unavailable`, `method_limit_unavailable`) and writes are stopped (`errorType = state`, or a 503 for a method) |
| A draft is missing | `tool_call` with `errorType = state`, `tool_state_error`, `draft_expired` | Drafts expire after 24 hours (the alarm in src/state/user-state.ts) |
| A bulk import is stuck | `get_import_status`, then `import_batch`, `import_retry`, `import_refused` | `import_dead_letter` lines and the `-dlq` queue's backlog in the dashboard. `import_refused` means the user lost the right mid-run |
| A sales report never finishes | `get_report_status`, then `report_started`, `report_failed`, `report_refused`, `report_expired` | The run in the Workflows dashboard shows which step failed or is waiting. `report_create_error` means no run was ever started |
| An event never arrived | `event_publish_failed`, `event_sweep`, `event_delivery`, `event_retry`, `event_delivery_gave_up` | The sweeper re-sends every minute. `event_dead_letter` lines and the events `-dlq` backlog show messages that ran out of retries. `event_subscriber_removed` means the user is no longer a member, so their subscriptions ended |
| Company settings or playbook look stale | `settings_cache_*_error`, `playbook_cache_*_error` | KV can be up to a minute behind. The tool reads Neon when the cache fails |
| A gap in the audit log | `audit_write_failed` | The call itself worked. The line has the tool, outcome and request id the row would have held |
| A confirmation keeps being refused | `confirmation_refused` | The sealed token was for another user, tool, arguments, or it expired |

To follow one call end to end: find its `tool_call` line, copy the `requestId` and filter on it (every line of that request), then open the `traceId` for the timings.

## What never goes in a log line or a span

- Tool arguments and results, rows, SQL values, product or customer names
- Names and email addresses: users are ids only
- Tokens, confirmation tokens, connection strings, API keys
- Error messages from the database, which can quote values: only the error's code and names (src/db/log-error.ts)

Traces are shown to anyone who can open the account's dashboard, so a span carries only ids, our own resource names, counts and outcomes.

## Tests that check this

- `test/observability.test.ts`: one `tool_call` line per call over MCP, with the right fields, `errorType` for a refused call, no token, email or argument in any line, and the span helper passing results and errors through
- `test/log-safety.test.ts`: database errors are logged without their values
- `test/audit-and-limits.test.ts`: the audit row for every tool call
