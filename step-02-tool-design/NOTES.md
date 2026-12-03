# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.fde-bootcamp.workers.dev/mcp

The step 1 demo tools are replaced by a notes toolset for Stockroom's sales reps. The notes are stored in a Workers KV namespace bound as `NOTES`, never in the Worker's memory.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists notes newest first (ID, title, category, date, no body). Optional `category` filter, `limit` 1 to 50 (default 10), `cursor` for the next page. | read-only, idempotent |
| `get_note` | Returns one note in full by its `id`. | read-only, idempotent |
| `create_note` | Saves a new note: `title` (1 to 100 characters), `body` (1 to 2,000), `category` enum (`call`, `meeting`, `follow_up`, `order`, `general`; default `general`). Returns the new ID. | write, not idempotent |
| `delete_note` | Permanently deletes one note by its `id`. | write, destructive, idempotent |

Every tool returns a short text summary and `structuredContent` that matches its Zod output schema. Bad input, a missing note or a KV failure comes back as a recoverable error (`isError: true`) that says what to do next, never a throw.

## Why the notes are not kept in memory

Cloudflare runs many copies of the Worker at once and can stop any copy between two calls, and `createMcpHandler` builds a new server for every request. A note kept in a variable would be missing from other copies and lost when a copy stops. KV is one store every copy reads. It is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.

## How it is built

| File | Purpose |
| --- | --- |
| `src/notes/store.ts` | All KV reads and writes, the shared Zod schemas, and time-sorted note IDs so the newest notes list first. |
| `src/tools/*.ts` | One file per tool: schemas, description, annotations and handler. |
| `src/tools/errors.ts` | `toolError()` and `storageError()`: recoverable error results; KV details go to the logs, not to the model. |
| `src/tools/bad-create-note.ts` | A deliberately bad `save` tool, not registered, used only for the comparison. |
| `tool-design-comparison.md` | Why `create_note` gets called correctly more often than `save`. |
| `test/stateless.test.ts` | 16 tests: tool contract (titles, output schemas, annotations), concurrent notes in KV, paging, delete, and error messages (including a simulated KV outage). |

## Tool-selection prompts

Sent in this order, in one chat, in Claude and in ChatGPT. None of them names a tool.

| # | Prompt | Expected tool calls |
| --- | --- | --- |
| 1 | Jot down two things for me: Ali from Karachi Foods called and wants our new price list by Friday, and Sana at Lahore Mart just ordered 40 cartons of green tea. | `create_note` twice: one note for Ali (`follow_up` or `call`), one for Sana (`order`) |
| 2 | What have I written down so far? | `list_notes` (not `get_note`) |
| 3 | What exactly did Ali want, and by when? | `get_note` with Ali's note ID (`list_notes` first if the ID is not in the chat) |
| 4 | Just show me the things I still need to follow up on. | `list_notes` with `category: "follow_up"` |
| 5 | I've sent Ali the price list, so get rid of that note. | `delete_note` with Ali's note ID only (the host may ask to confirm) |

## Problems I hit

- **The KV namespace ID did not save** the first time I pasted it into `wrangler.jsonc`. The typecheck still passed, because types only need the binding name; a wrong ID would only fail at deploy. Saving the file fixed it.
- **One test run timed out** on a slow cold start (vitest's default is 5 seconds). It did not repeat, and `testTimeout` is now 30 seconds in `vitest.config.ts`.

## Reflection

- **What I learned:** Tool names, descriptions and schemas are prompts for the model; a vague one gets called at the wrong time. Annotations (read-only, destructive, idempotent) let the client decide when to ask the user first.
