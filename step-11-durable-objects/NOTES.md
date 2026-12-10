# Step 11 notes

Live URL: https://learn-mcp-step-11.fde-bootcamp.workers.dev/mcp (deployed 2026-12-09, version a2761f83)

## What this step adds

Per-user state in a Durable Object, beside the stateless `/mcp` handler.

| Part | What it does |
| --- | --- |
| `UserState` Durable Object | One object per signed-in user in one company. It holds the user's draft order and the write rate limit. SQLite-backed, read and written with the synchronous KV API (`ctx.storage.kv`) |
| Draft tools | `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`. An order is built over several messages, chats or clients, then saved once |
| Rate limit | At most 20 write-tool calls per user per minute, checked first in every write tool |
| Alarm | Clears a draft left untouched for 24 hours, then deletes the object's storage |
| Migration 0013 | `orders.draft_id`, unique per company, so a draft is never saved twice |

## Naming: only from the verified tenant

- `userStateFor(ctx)` (`src/state/user-state-client.ts`) opens the object with `getByName(tenantObjectName(ctx))`, which gives `org:<orgId>:user:<userId>`.
- The company and user come from the verified token, and membership is re-checked in the database on every request. No tool takes a name, a company or a user as input.
- The name is the key to the object. A name taken from tool input would let a caller, or text injected into the chat, open another user's draft in another company.
- The company is part of the name, so the same user ID in two companies gets two objects.
- Defence in depth: the object stores its first owner and refuses any other caller (`claim()`), so even a wrong name can't hand one user's state to another.
- Architecture test: only `src/state/` touches the `USER_STATE` binding.

## Stateless handler vs. the old McpAgent

- `createMcpHandler` stays at module level and builds a new MCP server per request. There are no protocol sessions (the 2026-07-28 spec removed them).
- The Durable Object holds no MCP server or transport. Tools call it by RPC, like any other store.
- The old `McpAgent` put the MCP server inside a Durable Object, one per MCP session. A new chat, a reconnect or a second client started with empty state.
- Here the object is keyed by who the user is, not by the connection. The same draft shows in a new chat and in another client, for the same user in the same company only.

## Draft tools

| Tool | readOnly | destructive | idempotent | Why |
| --- | --- | --- | --- | --- |
| `add_to_draft` | false | false | false | Only adds to the user's draft; twice adds twice |
| `view_draft` | true | false | true | Only reads |
| `clear_draft` | false | true | true | Deletes the draft; again there is nothing to delete |
| `submit_draft` | false | false | true | Makes an order; again with the same draft returns the same order |

- `add_to_draft` checks the product and customer in Neon (inside `forTenant`) before the draft changes. Another company's id gets the same answer as a missing one.
- The draft holds ids, names and quantities only. Each line is charged the list price when the draft is submitted, the same rule as `create_order`.
- `submit_draft` saves the order with `create_order`'s logic (`createOrderFromDraft` in `src/sales/create-order.ts`):
  1. the object hands over the draft and marks it `submitting`, so it can't change meanwhile;
  2. Neon saves the order with the draft's id, in one transaction;
  3. only after Neon has committed, the draft is cleared.
- If Neon refuses the order, nothing is saved and the draft opens again. If the reply is lost, the draft stays `submitting`, and the next `submit_draft` finds the order by `draft_id` and returns it (`already_saved: true`) instead of making a second one.

## Rate limit

- `UserState.hitWrite()` keeps the times of the user's writes in the last 60 seconds (a sliding window). A fixed "per calendar minute" counter would let 20 calls at the end of one minute and 20 at the start of the next both pass.
- `checkWriteLimit(ctx, tool)` (`src/tools/write-limit.ts`) is the first line of all nine write tools: `create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `add_policy_document`, `invite_member`, `remove_member`.
- Read tools are never counted, and a refused call is not counted either, so waiting the time given is always enough.
- If the object can't be reached, the write doesn't run (fail closed), with a recoverable error.
- The refusal is a tool error the model can act on:

  > 429 Too Many Requests: this user has made 20 changes in the last minute, the most allowed. Nothing was changed. Wait N seconds, then try the same call again. Reading tools still work meanwhile. If the user is making many changes, tell them about the pause.

- The limit comes from `WRITE_LIMIT_PER_MINUTE` in `wrangler.jsonc` (`"20"`). The tests run with `"1000"` (`vitest.config.ts`), because the other suites make many writes per minute on purpose; a test checks that `wrangler.jsonc` still says 20. A value that isn't a whole number from 1 up falls back to 20, so a typo can't switch the limit off.
- Simultaneous calls: a unit test leaves exactly 20 places free, sends 30 calls at the same moment (`Promise.all`), and gets exactly 20 through and 10 refused. The object runs one call at a time, and each check-and-count has no `await` inside, so two calls can't both take the last place.

## Alarm, and what happens when no requests arrive

- Every change to the draft sets the alarm to 24 hours from now. An object has one alarm, so each change pushes the cleanup back.
- When the alarm runs, a draft touched less than 24 hours ago stays and the alarm moves to 24 hours after that touch. An older draft is cleared, even one stuck `submitting`.
- With no draft left, the alarm waits for the last counted write to leave the rate-limit window, then `deleteAll()` removes all the object's storage and its alarm. A write with no alarm set adds a short one, so counted writes are tidied too.
- Alarms run at least once (a retry can run one twice), so `alarm()` only looks at what is stored now and does what is still due.
- When no requests arrive, the object leaves memory within seconds to about two minutes (hibernated or evicted). Its memory is gone, but its storage stays, and we keep nothing in memory. An idle object pays no duration, only for what it stores.
- At the alarm's time Cloudflare wakes the object even if nobody calls it: the constructor runs again, then `alarm()`. After the cleanup the storage is empty, so it costs nothing, and the user's next call starts it fresh.

## Tests

| Run | Result |
| --- | --- |
| Full suite before deploy (38 files) | 432 of 432 passed |
| `test/user-state.test.ts` | Same user ID in two companies gets two objects that share nothing; a caller who isn't the owner is refused |
| `test/draft-tools.test.ts` | Build, view, clear, submit; refused ids leave the draft as it was; a retried submit returns the same order; Neon refusing keeps the draft open |
| `test/write-limit.test.ts` | Below the limit passes; the 21st is refused with the right wait; old writes are forgotten; every write tool checks, reads never count; 30 simultaneous calls let exactly 20 through; one user's limit doesn't slow another |
| `test/draft-alarm.test.ts` | The alarm is set and moved on each change; a 25-hour-old draft is cleared and the storage emptied; a fresh draft stays; recent writes are kept; running twice is harmless |
| Cross-tenant suite (`test/tenancy/`) | The four draft tools tried both ways (shared tier against the dedicated database): the victim's draft never shows, changes or gets submitted |

Two things I found while testing:

- `expect(stubCall).rejects` on a Durable Object RPC promise also reports an unhandled rejection in the Vitest plugin. Awaiting the call in `try/catch` fixed it.
- An alarm set for "now" fires by itself at once and races `runDurableObjectAlarm`. The alarm tests set it an hour ahead, then run it.

Neon sometimes dropped connections during long runs ("Connection terminated unexpectedly"); those files passed when run again.

## Resources

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-11` |
| D1 (sign-in) | `learn-mcp-step-11-auth` |
| KV (config cache) | `learn-mcp-step-11-config` |
| Hyperdrive (caching off) | `learn-mcp-step-11-db`, `learn-mcp-step-11-db-enterprise-1` |
| Neon branches | `step-11` and `step-11-dev`, in both projects |
| Durable Object | `UserState`, binding `USER_STATE`, migration tag `v1` (`new_sqlite_classes`) |

The Cloudflare account allows 10 Hyperdrive configs, and it was full. `docs/costs-and-cleanup.md` doesn't mention this limit. I deleted step 06's Hyperdrive config (`learn-mcp-step-06-db`) to make room, so step 06's Worker can no longer reach its database.

## Production companies

| User | Company | Tier | Tested in |
| --- | --- | --- | --- |
| Uzair | Uzair's company | shared | Claude |
| Qassim | Qassim's company | enterprise (its own Neon database) | ChatGPT |

Each company was seeded with 130 sample orders, and each company's orders are only in its own database (shared: Uzair 130, Qassim 0; enterprise: Uzair 0, Qassim 130).

## Testing in Claude (Uzair)

Screenshots: `claude.png`, `claude-2.png`, `claude-check-draft-and-summit.png`, `claude-rate-limit.png`.

- Top products and customers came back as two charts: Bubble Wrap Roll 50m first, Little Sprouts Daycare first.
- Over two messages Claude built a draft for Little Sprouts Daycare: 5 x Bubble Wrap Roll 50m, then 3 x Packing Tape 48mm.
- "What is in my draft order right now?" showed both lines from `view_draft`.
- `submit_draft` saved it as **SO-10131**, $109.10 (5 at $19.90 and 3 at $3.20), and `list_orders` showed it first. "Show my draft order again" then said the draft was empty.
- The order is dated 2026-12-10, while it was still 9 December locally. Orders are dated in UTC; Claude noticed and explained it.
- Rate limit: 45 `add_to_draft` calls, **40 succeeded and 5 failed** (calls 21, 23, 26, 42 and 45). The first error was the 429 above, with "Wait 1 second".

## Testing in ChatGPT (Qassim)

Screenshots: `chatgpt.png`, `chatgpt-add-product-in-draft.png`, `chaygpt-check-draft-and-saved-product.png`, `chatgpt-check-again-draft.png`, `chatgpt-rate-limit.png`.

- The same top products, as a chart.
- The draft was built over two messages (5 x Bubble Wrap Roll 50m, then 3 x Packing Tape 48mm), and ChatGPT showed the draft id and "Open" status.
- The draft showed again in a later message, then `submit_draft` saved it as **SO-10131**, $109.10, shown in the orders table. Afterwards the draft was empty.
- Each company has its own SO-10131: the numbers count per company.
- Rate limit: 45 calls in 1 minute 38 seconds, **30 succeeded and 15 failed**. The first error was the same 429 message.

## Reading the rate-limit results

Neither client sent the 45 calls at once: both ran them one after another while the window refilled, which is why more than 20 got through in total.

- The limit is 20 in any 60 seconds, not 20 in the whole test. 40 allowed writes need the 1st and the 21st to be more than a minute apart, so Claude's run took over two minutes.
- Claude's first refusal said "Wait 1 second" on call 21. That means call 21 came about 59 seconds after call 1: Claude made about one call every 3 seconds, the same pace as the window refills. So only a few calls hit a full window.
- Claude said that "40 writes got through within about a minute" and that the limiter "refills about once a second". The wait time shows the calls were slower than that: it judged the timing wrong. The limiter was working as designed.
- ChatGPT was faster (45 calls in 98 seconds, about 2.2 seconds each), so more calls hit a full window: 30 passed, 15 refused.
- The proof that the limit holds when calls really are simultaneous is the unit test (30 at once, exactly 20 through).

Both test drafts were left in place (Claude's with 40 units, ChatGPT's with 30, no customer). The alarm clears them 24 hours after their last change.

## Seeing the Durable Object in the dashboard

1. Cloudflare dashboard, **Durable Objects** page.
2. Choose the `UserState` namespace of `learn-mcp-step-11`.
3. **Data Studio**: enter an object's name, `org:<orgId>:user:<userId>`. The storage holds `owner`, `draft` and `writes`. Queries there run on the real objects and are billed, so use it only to look.
4. **Metrics**: requests and memory for the namespace, or one object by filtering on its name.
5. **Observability**: logs, for example `draft_expired` from the alarm. `write_rate_limited` is in the Worker's own logs.

The alarm itself isn't shown in the dashboard; code reads it with `getAlarm()`.

## Reflection

**What I learned.** I learned how a Durable Object keeps a draft order that can be used from Claude and from ChatGPT. I also saw that we can put a rate limit in our own Worker.

**What was hard and how I got past it.** The account had reached its limit of 10 Hyperdrive configs, so the new one for this step could not be created. I deleted `learn-mcp-step-06-db`, because step 06 had already been completed and summit.
