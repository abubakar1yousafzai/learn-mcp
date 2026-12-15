# Step 15 notes: Events

## Where subscriptions and threshold state live (prompt 4)

### Subscriptions: in each user's UserState Durable Object

A webhook subscription (its URL, its signing secret, its event, its filter and its expiry) is stored in the subscribing user's own `UserState` object from step 11, named `org:<orgId>:user:<userId>` from the verified token. It also holds a note per delivered event (`delivered:<subscription>:<event>`) for one week, which is how a duplicate queue message is skipped.

The trade-off between the two options in the prompt:

| | Per user, in `UserState` (chosen) | One object per company, `org:<orgId>` |
|---|---|---|
| Where the secret lives | Only in the subscriber's own object, which only that user's verified requests can name | In one object with every member's secrets |
| Removing a member | Their object stops being reached: the consumer checks membership before every delivery and ends all their subscriptions | Their entries must be found and removed inside the shared object |
| Fan-out of a company-wide event | Must find every subscribed user first | One place already holds everyone |
| Load | Spread across users | Every event of a company goes through one object, one request at a time |

The cost of the per-user choice is the fan-out. `sales.threshold_reached` concerns the whole company, so the consumer has to find every user who subscribed. That is solved with a small index in Neon, `event_subscribers (org_id, user_id, name)`, under the same row-level security as every business table. It holds only who subscribed to which event, never a URL or secret. The consumer reads it for the company whose events it is delivering, then calls each listed user's object. The index can drift (for example, a subscription that expired), so it is treated as a hint: when an object reports that a user no longer has a subscription to an event, the consumer deletes that index row.

### Threshold state: in Neon, in the outbox itself

The "already announced this month" state is not kept in any Durable Object. The event's id is `sales.threshold_reached:<YYYY-MM>`, and the outbox has `unique (org_id, event_id)`. So the database itself refuses a second event for the same month. The check runs in the order's own transaction, under the company's order-number lock, so two orders saved at the same moment can't both claim the crossing. Keeping this state next to the orders also means it can never disagree with them: a rolled-back order never marks a month as reached.

## How an event travels

1. **The order's transaction.** `create_order`, `submit_draft` and the bulk-import consumer all save orders through `createOrder`. In the same transaction, `createOrder` also writes `order.created` to `event_outbox`, and `sales.threshold_reached` if the month reached the company's `monthly_sales_target`. Either the order and its events commit together, or neither does.
2. **After the commit.** The caller sends one small message (the step 7 tenant envelope) to the `learn-mcp-step-15-events` queue and answers at once. If that send fails, nothing is lost and the tool call does not fail: the events are still unpublished in the outbox.
3. **The sweeper.** A cron trigger runs every minute. For each company database, it asks `pending_event_orgs()` which companies have events still unpublished after a minute, and sends a fresh message for each. It runs as the service identity `service:event-sweeper` and reads company ids only.
4. **The consumer.**
   - It reads the company's unpublished events and subscribers, under that company's row-level security.
   - It re-checks each subscriber's membership in D1 and delivers through that user's object.
   - It then marks the events published.
   - A webhook that keeps failing is retried 4 times (about 3 minutes). After that the events are marked published anyway, and stay readable by `events/poll` for 30 days.

An event reaches only subscribers in its own company: the events, the subscriber index and the users' object names all come from that company's rows.

## Delivery modes

- **Poll** (`events/poll`): built. It needs no server state, because the cursor says where the client was.
- **Webhook** (`events/subscribe`, `events/unsubscribe`): built. This is the mode ChatGPT supports.
- **Push** (`events/stream`): not built. A stateless Worker would have to hold an SSE stream open and query Neon every few seconds for each listener, and no client we test supports push (the client matrix lists no Events support for Claude, and webhook only for ChatGPT). The server answers `events/stream` with `-32601`.

## Webhook URL checks

We check every URL ourselves, when the client subscribes and again before every delivery (`src/events/webhook.ts`):

- **https only.**
- **The host must be a public name.** IP literals are refused, and so are local names: `localhost`, `*.local`, `*.internal`, and names with no dot.
- **Every resolved address must be public.** The host is looked up over DNS-over-HTTPS (A and AAAA). If any address is private, loopback, link-local (including 169.254.169.254), carrier-grade NAT, documentation, multicast or reserved, the URL is refused.
- **Redirects are never followed** (`redirect: "manual"`).
- **New subscriptions must be verified.** The receiver must echo a signed challenge before the subscription is stored.

Known limit: DNS rebinding. A Worker's `fetch` can't be pinned to the address we checked, so a name could resolve to a public address for our check and to a private one a moment later. Checking again before every delivery narrows that window; Cloudflare's own refusal to reach internal addresses is the second guard, not the only one.
