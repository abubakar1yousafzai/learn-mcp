# Step 03 notes: Resources and Prompts

Live `/mcp` URL: https://learn-mcp-step-03.fde-bootcamp.workers.dev/mcp

## What this step adds

| Feature | Primitive | Who picks it |
| --- | --- | --- |
| `list_notes`, `get_note`, `create_note`, `delete_note` | Tool | The model |
| Each note at `note://{id}` | Resource | The user or the host app |
| `summarize_notes` (optional `tag`) | Prompt | The user |

## Watching the list-changed notification

The server publishes `notifications/resources/list_changed` after `create_note` or `delete_note`. The automated tests only check that the tools call `handler.notify.resourcesChanged()`, because the test runner cannot read a `subscriptions/listen` stream while another request writes to it. So the stream itself is checked by hand:

1. Run `npm run dev` in this folder.
2. In a second terminal, open a listen stream (it stays open):

   ```bat
   curl.exe -N http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: subscriptions/listen" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"subscriptions/listen\",\"params\":{\"notifications\":{\"resourcesListChanged\":true},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientInfo\":{\"name\":\"curl\",\"version\":\"1.0.0\"},\"io.modelcontextprotocol/clientCapabilities\":{}}}}"
   ```

3. In a third terminal, create a note:

   ```bat
   curl.exe http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: tools/call" -H "mcp-name: create_note" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"create_note\",\"arguments\":{\"title\":\"Ping\",\"body\":\"Notify me\"},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientInfo\":{\"name\":\"curl\",\"version\":\"1.0.0\"},\"io.modelcontextprotocol/clientCapabilities\":{}}}}"
   ```

4. The second terminal prints `notifications/resources/list_changed`.

The notification only reaches listen streams open on the same Worker isolate, because the handler's event bus lives in memory. That is fine here: the notification is only a hint to fetch `resources/list` again, and KV always has the real list.

## Why MCP prompts are rarely used today

- **The user has to know the prompt exists and pick it.** A prompt does nothing until someone opens a slash or attach menu, finds `summarize_notes` and runs it. Most people just type what they want, so the prompt is never picked.
- **Clients show prompts differently, or not at all.** One client puts them in a slash menu, another in an attach menu, and some don't show MCP prompts at all. A feature you can't count on in every client is hard to design around.
- **A prompt is only a starting message.** It writes the first request and then stops. It can't guide the model later in the chat, and the model can't reach for it on its own when a task needs it.
- **Tools and descriptions took over most of the job.** Good tool names, descriptions and error messages already tell the model how to use the server, so a fixed template adds little.

MCP prompts are still in the 2026-07-28 spec and are not deprecated. They are simply rarely the best choice, so this step keeps to one small prompt.

## How a skill served over MCP (step 10) differs

| Question | MCP prompt (`summarize_notes`) | Skill over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The user, by hand, from a menu | The model, when the task matches the skill's description (after the user or an admin has approved the server's skills) |
| **When it loads** | Only when the user runs it. Its whole text goes into the chat at once, as the first message | The model sees only each skill's name and description at first. It loads the full instructions (a `skill://` resource read with `resources/read`) only when a task needs them, which is called progressive disclosure |
| **What it holds** | One message template with string arguments | Full instructions, and optional extra files, on how to do a job with the server's tools |
| **Across clients** | Each client shows prompts its own way, and some don't show them | The model decides to use it, so no special menu is needed. It is built on resources, which clients already read, and it is versioned on the server next to the tools it describes |

**Why a skill works better across clients.** A prompt depends on each client's UI to show it to a person, and that UI differs between clients. A skill depends on the model noticing that a task matches, which works the same way wherever the model runs. Users also don't need to remember it exists. The server keeps the skill next to its tools, so when a tool changes, the skill can change in the same deploy. The server knows who is calling, so it can also serve each company its own skill.

One caveat: Skills over MCP is still a Beta extension, and client support is rolling out (see the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)). So "better across clients" is the direction, not something every client supports yet.

## Tool, resource or prompt? A review of the whole server

The test I used for each feature:

- **Does it change anything?** Then it must be a tool. Resources are read-only and prompts only write a message.
- **Who should decide when it is used?** The model: a tool. The user or the app, to add context on purpose: a resource. The user, to start a repeated task: a prompt.
- **Does it need inputs the model chooses (filters, paging)?** That points to a tool.

### Tools (the model decides)

| Feature | Why it is a tool |
| --- | --- |
| `list_notes` | The model needs it in the middle of a task, with inputs it chooses: a category filter, a page size and a cursor. It is also how the model finds an ID it doesn't have. Read-only, so it is marked `readOnlyHint: true`. |
| `get_note` | The model reads one note when the conversation needs it, for example to quote it. This overlaps the `note://{id}` resource on purpose (see below). |
| `create_note` | It writes to KV, so it has a side effect. Only a tool can do that. Not idempotent: two calls save two notes. |
| `delete_note` | It removes data for good, so it is a tool marked `destructiveHint: true`, which lets the host ask the user first. |

### Resources (the user or the app decides)

| Feature | Why it is a resource |
| --- | --- |
| `note://{id}` (template, list and read) | A rep wants to attach a specific account's note to the chat on purpose, before asking anything. That is context the person chooses, not a call the model makes, so a read-only resource fits. Each note has a fixed address and no side effects. |
| `notifications/resources/list_changed` | Not a primitive of its own. It belongs to resources: it tells a listening client that the resource list changed, so it can show the new or removed note. |

### Prompts (the user decides)

| Feature | Why it is a prompt |
| --- | --- |
| `summarize_notes` (optional `tag`) | A manager runs the same weekly summary again and again. A prompt turns that into one pick from a menu with a fixed shape (highlights, follow-ups, orders) instead of retyping it. It changes nothing itself; it asks the model to use the read tools and resources. |

### Why `get_note` and the `note://{id}` resource both exist

They read the same note through the same `getNote` function in `src/notes/store.ts`, so there is one source of truth. They are not duplicates, because a different party is in control. The resource is for the person who wants to attach a note. The tool is for the model, which in many clients cannot read a resource by itself in the middle of a task (resources are chosen by the user or the app, not the model). Dropping either one would take that path away from someone.

### What should move, or be added

1. **`summarize_notes` should become a skill in step 10.** A weekly sales review is a procedure, and the model should reach for it whenever someone asks "how did this week go?", without the user having to find a menu. Keep the prompt for now, because this step asks for one, and move the procedure into the step 10 skill.
2. **Send `notifications/resources/updated` when an attached note is deleted. (Done.)** A delete used to send only `list_changed`, so a client that subscribed to that note's URI was not told the note itself was gone. Now `delete_note` also calls `handler.notify.resourceUpdated("note://<id>")`. Notes can't be edited, so a delete is the only change to one note. Checking it with curl found a second gap: the server must declare `resources: { subscribe: true }`, or it silently drops a client's `resourceSubscriptions`. That capability is now set in `src/server.ts`, and a test checks it. To watch it, open the listen stream with `"notifications":{"resourcesListChanged":true,"resourceSubscriptions":["note://<id>"]}` and then delete that note: the stream prints `list_changed` and then `resources/updated` with the note's URI.
3. **`resources/list` stops at the newest 50 notes.** The SDK gives a template's list callback no cursor, so the list can't page. That is fine at this size, and older notes are still readable by URI and through `list_notes`. If a rep ends up with hundreds of notes, a better design is a few fixed resources such as "this week's notes" instead of one long list.
4. **Nothing should move from tool to resource or back.** The writes must stay tools. The two read tools stay, for the reason above.

## Testing

Tested the live server in Claude, ChatGPT and the MCP Inspector: a note attached as a resource and the `summarize_notes` prompt worked in all three. Screenshots: `claude.png`, `claude-2.png`, `chatgpt.png`, `chatgpt-2.png`, `mcp-inspector-resources.png` and `mcp-inspector-prompt.png`.

## Reflection

- What I learned: I learned what a resource is: read-only data at a fixed URI (like `note://{id}`) that the user or the app chooses to attach, while the model chooses tools. I also understood how the notification feature works: after a note is created or deleted, the server sends `list_changed` (and `resources/updated` for a deleted note), but only to clients that keep a `subscriptions/listen` stream open, and only if the server declares the capability for it.
- What was hard and how I got past it: Testing the `subscriptions/listen` stream in Vitest was hard, because the test runner could not read the stream while another request wrote to it ("Cannot perform I/O on behalf of a different request"). I got past it by checking in the tests that the tools call `handler.notify`, and by checking the real stream by hand with curl against `npm run dev`.
- What I will learn next on my own: How to make a notification reach every copy of the Worker, not only the one that holds the listen stream, using Durable Objects (step 11), because in production Cloudflare runs many copies and the in-memory event bus only reaches its own.
