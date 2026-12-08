# Step 09 notes

Live URL: https://learn-mcp-step-09.fde-bootcamp.workers.dev/mcp (deployed 2026-12-08, version 4505cbb5)

## What this step adds

Three MCP Apps widgets, written in React, served as `ui://` resources. They use only the standard `@modelcontextprotocol/ext-apps` APIs (2.0.4), with nothing specific to Claude or ChatGPT.

| Widget | Shown by | What the user can do in it |
| --- | --- | --- |
| Orders table (`ui://stockroom/orders-table.html`) | `list_orders` | Sort by any column; **Load more** fetches the next page |
| Sales chart (`ui://stockroom/sales-chart.html`) | `get_sales_summary` | Switch between Month, Product and Customer; show the numbers as a table; hover or focus a bar for its details |
| Order form (`ui://stockroom/order-form.html`) | `open_order_form` (new, read-only) | Pick a customer, products and quantities, see the total at list prices, and press **Create order** |

- Each tool still returns a short text summary next to its structured content. A client that shows no widgets gets the text, so every tool still answers.
- `open_order_form` saves nothing. Only the form's button creates an order, so the user's click is the confirmation. It can start filled in: ids the model passes that don't exist in the company (or belong to another company) are dropped.
- `create_order` has no widget of its own. The form calls it.

## The widget build

- `npm run build:widgets` (`scripts/build-widgets.ts`) builds every folder in `widgets/src/` with Vite 8, `@vitejs/plugin-react` and `vite-plugin-singlefile`. The result is one HTML file per widget in `widgets/dist/`, with the JavaScript and CSS inlined.
- Why one file: the host renders a widget in a sandboxed iframe whose Content Security Policy blocks other origins, CDNs included. The build fails if a page would still load anything from outside (`<script src>`, a stylesheet link, an import of a URL).
- The Worker imports each page as a string (Wrangler's default rule for `.html`), and `src/widgets/resources.ts` serves it with `registerAppResource` and the MIME type `text/html;profile=mcp-app`. No `csp` is declared, so the host blocks every outside origin.
- `npm run dev`, `npm test` and `npm run deploy` build the widgets first. `widgets/dist/` is git-ignored.
- Sizes: about 452 to 458 KB per page (React plus the MCP Apps runtime). The deploy upload is 1.61 MB gzipped, under the free plan's 3 MB.
- The tools' output schemas moved to `src/schemas/` (Zod only). The tools and the widgets import the same schema, and each widget checks the result it receives before drawing it. A test checks that no SQL or tenant code ends up in the widget pages.

## How a widget calls a tool through the host

The widget can't reach the server itself. It lives in an iframe that can only exchange messages with the host.

1. The user presses **Create order** (or **Load more**, or **Product** in the chart).
2. The widget calls `app.callServerTool({ name: "create_order", arguments: {...} })`.
3. The MCP Apps runtime sends that to the host as a `tools/call` request, by `postMessage`.
4. The host forwards it to this server over the user's own connection, with the user's own token.
5. The tool runs exactly as when the model calls it: the company comes from the token (`tenantOf`), the schema checks the arguments, and the transaction checks that the customer and products are the company's.
6. The result comes back the same way, and the widget shows it. It then tells the model what happened with `app.updateModelContext`, without a message in the chat.

The widget never sends a company or a user. If a host can't call tools for a widget (no `serverTools` capability), the form's button becomes **Send to chat**, which hands the order to the model with `app.sendMessage`, and the model calls `create_order` itself.

## Choosing the screen

The model picks a tool, and so a screen, from the descriptions alone. Each description now says which screen the tool shows, which requests it is for, and which tool fits other requests:

| Tool | Screen | For |
| --- | --- | --- |
| `list_orders` | table | seeing, listing, finding or checking orders |
| `get_sales_summary` | chart | trends, charts, growth, top products, biggest customers |
| `open_order_form` | form | placing, entering or starting an order |
| `create_order` | none | only an order the user gave in full and confirmed in the chat |
| `answer_business_question` | text | average order value, revenue by city or category, repeat, lapsed or unsold, biggest orders |

The biggest change was in `answer_business_question`. Its description used to say to use it "whenever the user asks about revenue, products, customers or orders", which could take the chart's and the table's requests to a tool with no screen. Tests in `test/widgets.test.ts` check that each description keeps its screen and its pointers. They can't prove the model chooses well. That needs the clients, below.

## Tests

| Run | Result |
| --- | --- |
| Full suite before deploying (`npm test`) | 32 files, **367 / 367 passed** |
| Typecheck (Worker, tests, widgets) | 0 errors |

New or changed for this step:

- `test/widgets.test.ts`: every tool's `resourceUri`, every widget page readable with the MCP Apps MIME type, self-contained, identical for everyone and free of company data; results match the widgets' schemas and stay under 130,000 characters at the largest size; the arguments the widgets send (next page, regroup, create order from the form's ids) work; `open_order_form` saves nothing and drops unknown ids; the descriptions steer to the right screen.
- `test/widget-build.test.ts`: each built page is one self-contained HTML string, with no SQL or tenant code in it.
- `test/tenancy/tools.test.ts`: `open_order_form` asked to start with the other company's customer and product gives an empty start and no trace of that company.
- `test/tenancy/resources-prompts.test.ts`: both companies see exactly the same widget pages, with nothing of either company in them.
- `test/architecture.test.ts`: the forTenant rule only looked for `registerTool(`, so tools moved to `registerAppTool` had dropped out of it. It now checks both.

## Production companies

| Client | Company | Tier |
| --- | --- | --- |
| Claude | Ali's company (A) | shared database |
| ChatGPT | Umar's company (B) | enterprise, its own Neon project |

Both were seeded with the sample sales (17 customers, 16 products, 130 orders). Counted as the owner: each company's rows exist only in its own database, with 0 in the other. Policies were not embedded on this step's production (the widgets don't need them), so `search_sales_policy` answers that there are no policies.

## Testing in Claude and ChatGPT (2026-12-08)

Screenshots: `claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png` (Claude, dark theme) and `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png` (ChatGPT, dark theme).

| Prompt | Claude (A) | ChatGPT (B) | Result |
| --- | --- | --- | --- |
| "Show me our orders from last month." | Orders table: 12 orders, $6,413.10, 2026-11-01 to 2026-11-30 | The same table, same 12 orders | ✅ Table in both |
| "I want to place a new order." | Order form, empty, Create order disabled until a customer is chosen | The same form | ✅ Form in both |
| "Chart our revenue by month for this year." | Sales chart, Jan to Nov 2026: 120 orders, $91,896.60 | Not tried | ✅ Chart in Claude |
| "How are sales going?" | Not tried | Sales chart, all dates: 130 orders, $98,584.65 | ✅ Chart, not text |
| "What's our average order value?" | Text only, about $766 for 2026 | Not tried | ✅ No widget, as intended |

Both companies have the same sample sales, so the same numbers in both clients are expected.

### What behaved differently between the clients

- **ChatGPT adds its own content under the widget.** Under our widget it drew its own summary cards ("12 orders, $6,413.10", "Overall sales performance" with four figures), green labels ("12 orders found", "Order form ready"), and a long text answer with bullet points that repeat the widget's data. None of this comes from this server: the server returned the same result as in Claude. It also varied between chats: in another chat the extra text wasn't there.
- **Claude kept its reply short.** One short paragraph under the widget ("The table above has all 12 orders..."), with no repeated list.
- **ChatGPT made up a feature.** Under the orders table it wrote "You can sort the table or open an order to inspect its details". Sorting works, but the table has no way to open an order.
- **How the widget is labelled.** Claude shows the connector and tool name (`list_orders`) with an "Unverified" badge, and buttons to expand, flag and view the code. ChatGPT shows the tool's title ("Opened List orders", "Opened Sales summary") with an expand button.
- **Theming:** in both clients' dark themes the widgets used dark backgrounds and light text, and the chart's bars were readable. Month labels on the chart didn't collide (every second month is labelled).

A possible fix for the repeated data, not made: when the client says it can show widgets, add a line to the tool's text such as "The user can see these orders in the table; don't list them again." The model still decides, so it would make repeats less likely, not impossible.

### Tool callbacks and error states

I checked these by hand after the first round. All passed. Screenshot: `claude-4.png` (Load more, and the order made from the form).

| Check | Result |
| --- | --- |
| "Show me all our orders.", then **Load more** | ✅ The first page had 50 orders; Load more added the next 50 (100 shown, $70,740.60), and the button stayed because there are 131 in all |
| Creating an order from the form, then "What did I just order?" | ✅ The form created **SO-10131** (Corner Cup Cafe, 1 Bubble Wrap Roll, $19.90), the newest order in the table, and Claude named it as the order placed from the form |
| Switching the chart to Product, then Customer | ✅ Passed |
| Claude Desktop | ✅ Passed |
| Order date before 2000 in the form | ✅ Passed |
| A month with no orders | ✅ Passed |
| Stopping a tool call | ✅ Passed |

Only the first two rows have a screenshot (`claude-4.png`). I checked the others by hand and didn't save screenshots of them.

Not tested: the light theme. I couldn't find a light-theme setting in Claude or ChatGPT, so both rounds were in the dark theme.

One more thing in `claude-4.png`: the table shows 100 orders, but Claude's reply under it says "your 50 most recent orders". That reply was written right after the first page arrived, before Load more was pressed. The widget only updates the model's context afterwards (`updateModelContext`), for the next turn, so the text above it doesn't change.

## Practice questions

Practice: (write your answers here, for example 1 B, 2 D, ...)

## Reflection

**What I learned.** In this step I understood MCP Apps and how they work: what a UI resource is and how it works, and how widgets work. MCP Apps were a new concept for me.

**What was hard and how I got past it.** ChatGPT repeats the data. Under the widget it draws its own cards and text, and it even made up a feature ("open an order"). That comes from the model, not from my server, so I wrote it down as a difference between the clients. The architecture test also became weaker without anyone noticing: it only looked for `registerTool(`, so after `list_orders` moved to `registerAppTool` it was no longer checked. We changed the test so it checks both.

**What I will learn next on my own.** I will study MCP Apps in more detail from the book and apply them in my own project.
