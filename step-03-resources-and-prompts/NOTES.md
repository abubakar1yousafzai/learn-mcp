# Step 03 notes: Resources and Prompts

Live `/mcp` URL: not deployed yet (it will be `https://learn-mcp-step-03.fde-bootcamp.workers.dev/mcp` after the deploy step).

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

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
