# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.fde-bootcamp.workers.dev/mcp

A minimal remote MCP server for Stockroom on Cloudflare Workers, with two read-only tools:

- `greet`: takes a required `name` (1 to 100 characters) and returns a greeting.
- `get_time`: takes an optional IANA `timezone` (for example `Asia/Karachi`, default UTC) and returns the current time. An unknown time zone returns a clear, recoverable error.

Both tools return a short text summary and `structuredContent` that matches their Zod output schema.

## How it is built

| File | Purpose |
| --- | --- |
| `src/index.ts` | Creates the stateless `createMcpHandler` once at module level and serves `/mcp`. |
| `src/server.ts` | `createServer()`, the factory: builds a new `McpServer` and registers the tools on every request. |
| `src/tools/greet.ts`, `src/tools/get-time.ts` | One file per tool: Zod input and output schemas, description, annotations and handler. |
| `test/stateless.test.ts` | Sends 20 concurrent `greet` calls and checks that each answer has only its own name. |
| `wrangler.jsonc` | Worker `learn-mcp-step-01`, `compatibility_date` 2026-12-01, no `nodejs_compat` flag. |

## Run it locally

On Windows PowerShell, use `npm.cmd` and `npx.cmd` (plain `npm` is blocked by the script execution policy). In cmd, plain `npm` works.

```bash
npm install
npm run dev        # serves http://localhost:8787/mcp
```

Opening `/mcp` in a browser shows `Method not allowed`. That is expected: MCP clients send POST requests, and a browser sends GET.

To inspect it, run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, then **Connect**, **Tools** and **List Tools**.

## Test it

```bash
npm run typecheck  # wrangler types && tsc (src and test)
npm test           # Vitest inside the Workers runtime
```

The tests use `@cloudflare/vitest-plugin`, the new name of the deprecated `@cloudflare/vitest-pool-workers`.

## Deploy it

```bash
npx wrangler login # once, in the browser, with the bootcamp-only Cloudflare account
npm run deploy
```

Then add `https://learn-mcp-step-01.fde-bootcamp.workers.dev/mcp` as a custom connector in claude.ai or Claude Desktop, and as a custom MCP server in ChatGPT. There is no auth yet (it arrives in step 4), so the URL is public.

## Problems I hit

- **`wrangler types` crashed** with an access violation and a stack overflow in `workerd`. The cause was an old Microsoft Visual C++ runtime (14.13). Installing the latest Visual C++ Redistributable (x64) fixed it.
- **A shared server also passed the test.** When the `McpServer` was briefly created once at module level, the concurrency test still passed, because `greet` keeps no state. The factory is still required: from step 4, each request carries its own user, company and client capabilities, and a shared server could mix them between requests.

## Reflection

- **What I learned:** Deploying a Worker with Wrangler, and how the stateless McpServer factory builds a new server per request.
- **What was hard and how I got past it:** wrangler types crashed in workerd because of an old Visual C++ runtime (14.13); installing the latest Visual C++ Redistributable (x64) fixed it.
- **What I will learn next on my own:** Reading Worker logs with wrangler tail and designing tools the model chooses well.
