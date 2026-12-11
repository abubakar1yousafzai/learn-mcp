# Step 12 notes

Live URL: https://learn-mcp-step-12.fde-bootcamp.workers.dev/mcp (deployed 2026-12-10, version b63e29a4)

## What this step adds

Bulk order imports that run in the background on Cloudflare Queues, inside the same Worker that serves `/mcp`.

| Part | What it does |
| --- | --- |
| `bulk_import_orders` | Takes CSV text, checks it, records the import, puts the rows on the queue and answers at once with an `import_id`. Admins only |
| `get_import_status` | Rows saved, rows failed with reasons, and whether the import is finished. Only the signed-in user's own imports |
| `learn-mcp-step-12-order-imports` | The queue. Its consumer is the Worker's `queue()` handler, which writes the orders |
| `learn-mcp-step-12-order-imports-dlq` | The dead-letter queue, for messages that failed 5 times. Its consumer marks their rows failed so the import still finishes |
| Migration 0014 | The `imports` and `import_rows` tables, with row-level security like every business table |
| Cloudflare CLI | The step moved from Wrangler to `cf` 1.0: `cloudflare.config.ts`, the Vite plugin, `cf workers types` |

## How the queue works, in plain words

In short: the tool puts the work on the queue and answers right away ("it's being worked on"). The orders are saved in the background, row by row. When I asked again, `get_import_status` read the result and told me the import was finished.

### 1. The tool call (one or two seconds)

When I asked Claude to import the CSV, it called `bulk_import_orders`. The tool:

1. Checked I am an admin and under the write limit (20 writes a minute).
2. Checked the CSV: at most 100 KB, the right header, at most 1,000 rows.
3. Wrote a new row in `imports` with status `queued`.
4. Split the rows into messages of 50. My 20 rows made **one message**. Each message carries the tenant envelope (company, user and request ID) from my verified token.
5. Sent the message to the queue, and returned the `import_id` at once.

The tool wrote no orders, so Claude didn't have to wait, and a big file can't hit a tool call's time limit.

### 2. The queue

The queue waits for up to 5 messages or 5 seconds, whichever comes first, then calls the Worker's `queue()` handler with the batch. It is the same Worker as `/mcp`, not a separate server.

### 3. The consumer, for each message

1. **Checks authority again.** It reads my membership and role from D1 now, not the role I had when I started the import. If I had been removed or demoted, the import would stop as `refused`, with a reason, and no order would be written.
2. **Opens one transaction** through the step 7 tenant router, so the company's own database is used and row-level security applies.
3. **Handles each row in turn:**
   - If the row is already in `import_rows` (a retry or a duplicate delivery), it skips it. The key `(org_id, import_id, row_no)` means a message that comes twice never makes a second order.
   - If the row is bad, it records it as `failed` with the reason.
   - If the row is good, it creates the order and records the row as `saved`.
4. When every row has a result, it marks the import `done`.
5. It **acks** the message, which removes it from the queue, so the backlog goes back to 0.

### 4. Checking on it

My second prompt made Claude call `get_import_status`. It only reads `imports` and `import_rows`: rows saved, rows failed with reasons, and whether the import is finished. To keep the answer small, it lists at most 10 failed rows, then the most common reasons with counts.

### When something goes wrong

| What happens | What the consumer does | Why |
| --- | --- | --- |
| Neon, Hyperdrive or D1 can't be reached, a connection drops, a timeout | **Retry** the message after 30, 60, 90 seconds (at most 5 minutes). The transaction rolls back, so nothing is half written | It may work in a moment |
| A bad row, or an unknown customer or product | **Ack**, and record the row as `failed` with its reason | A retry would give the same answer |
| A malformed message, another company's or user's import, an import already finished | **Ack**, write nothing | A retry can't change it |
| The user was removed or demoted | **Ack**, mark the import `refused` | The right to import is gone |
| A message fails 5 times | It moves to the dead-letter queue. That consumer marks its unsaved rows `failed` and finishes the import | An import never waits forever |

A dead-letter queue with no consumer keeps its messages until retention runs out (four days by default, 24 hours on Workers Free), then deletes them, so the import would never finish.

## Sample CSV

`samples/orders-import.csv`: 20 rows, 13 good and 7 deliberately bad.

| Row | Why it fails |
| --- | --- |
| 4 | Customer 999 isn't in the company |
| 7 | Product 99 isn't in the company |
| 9 | Quantity 0 |
| 11 | A date in the future (2027-01-15) |
| 13 | A date that doesn't exist (2026-02-30) |
| 15 | Quantity `abc` |
| 17 | Only 3 values |

## Production companies

| Client | Company | Tier |
| --- | --- | --- |
| Claude | Uzair2.0's company | Shared |
| ChatGPT | Zia's company | Shared |

Both were seeded with `npm run db:seed -- <org id> --prod` (17 customers, 16 products, 130 orders).

## Results in Claude and ChatGPT

| Import | Client | Saved | Failed | Status |
| --- | --- | --- | --- | --- |
| `4fcb1938` | Claude | 0 | 20 | done |
| `b408feec` | Claude | 13 | 7 | done |
| `d84895b9` | ChatGPT | 13 | 7 | done |

The first Claude import ran before my company was seeded, so every good row failed with "customer_id ... was not found in your company". No order was written, and the import still finished with a reason for every row. After seeding, the same CSV gave 13 saved and 7 failed in both clients, each failed row with the reason from the table above.

Isolation check: asking for an import ID that isn't mine gives the same "not found" answer as an ID that never existed.

Both queues' backlogs (`npx cf queues metrics get <queue id>`) were 0 before and after the imports: each message was handled within seconds and acked.

## Tests

| Prompt | Files | Result |
| --- | --- | --- |
| 4, `bulk_import_orders` | `bulk-import`, `stateless`, `write-limit`, `company-members`, `roles`, `data-matrix`, `tenancy/tools`, `tenancy/kv`, `architecture` | All pass. Some first runs failed only on dropped Neon connections, and passed when run again |
| 5, the consumers | `import-consumer` (8), `architecture` (7) | All pass |
| 6, `get_import_status` | `import-status`, `stateless`, `data-matrix`, `tenancy/tools`, `tenancy/kv`, `tenancy/removal`, `architecture` | 102/102 pass |

The consumer tests hand messages to the Worker's `queue()` handler directly (`createMessageBatch` and `getQueueResult`), so they can deliver a message twice, change a user's role in between, or send a message to the dead-letter queue.

## Reflection

**What I learned.** I learned how to add a queue to our own Worker. I also learned that the tool puts our work on the queue and answers us right away, and then the orders are saved one by one in the background.
