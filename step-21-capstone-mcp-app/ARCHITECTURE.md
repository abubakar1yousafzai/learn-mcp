# Architecture: the rules this server keeps

Coding agents write most of this server's code, and nobody reads every line. So the shape of the server is the control: a few boundaries that every change must keep, checked by a machine on every push (book lesson 15.10). This page lists those boundaries and why each one exists.

Each rule was chosen by the owner of this fork from what the code did when the rule was written (step 17). Stockroom Inventory (step 21) started from the step 20 server and keeps the same rules. Rules about parts the capstone design left out (the KV cache, queues, events, sales reports, billing) were removed with those parts; see "Changes to the rules" at the end.

## How the rules are checked

| Check | What it covers | Run it |
| --- | --- | --- |
| `scripts/check-architecture.sh` | Rules 1 to 5 below: a search of `src/` and `widgets/src/` for each rule's pattern outside the files it allows | `npm run check:architecture` (CI runs it too) |
| `test/architecture.test.ts` | The bindings, auth and scope rules in "Rules checked by the tests" | `npx vitest run test/architecture.test.ts` |
| `test/stateless.test.ts` | Rule 5 on the real `tools/list`: no tool input names a company or user | `npx vitest run test/stateless.test.ts` |

The script prints `ok` or `FAIL` for each rule, with the file and line of every break. It exits 1 if a rule is broken, and 2 if it could not check (a folder or allowed file is missing, grep failed, or a rule's pattern no longer finds the thing even where it is allowed). Its top comment lists what a search cannot catch.

**Never change a rule and the code it governs in the same commit.** A rule that moves together with the code that breaks it has stopped being a rule. Change the code to fit the rule. If the rule itself is wrong, change it in its own commit, with the reason here.

## The modules

| Folder | Its job |
| --- | --- |
| `src/index.ts`, `src/handler.ts`, `src/server.ts` | The Worker's entry: sign-in, the tenant for each request, the MCP handler, registering tools |
| `src/tenant/` | The tenant context (who, which company, which role and tier) and the names built from it |
| `src/db/` | The only door to Neon: the connection, the transaction that sets the tenant, the tenant router |
| `src/secrets.ts` | The only reader of the Worker's secrets |
| `src/tools/` | One file per tool: its schema, description and handler |
| `src/schemas/` | Zod schemas shared by tools, the Workflow and widgets |
| `src/settings/` and `src/inventory/` | Business logic, called by tools with a connection from `src/db/` |
| `src/state/` | The UserState Durable Object and the only code that reaches it |
| `src/approval/` | The purchase-order approval Workflow, its Neon writes, and the only code that reaches it (`client.ts`) |
| `src/widgets/`, `widgets/src/` | The MCP Apps widget pages, and their React source |
| `src/ai/` | Embeddings for search by meaning (Workers AI, and a test embedder) |
| `src/audit/`, `src/observability/` | The audit log, the per-call log line and the spans |

## Rules checked by the script

### Rule 1: only the tenant module opens a transaction or sets the tenant

- **1a.** Only `src/db/tenant.ts` and `src/db/router.ts` run `begin`.
- **1b.** Only those two files call `set_config('app.tenant_id', ...)`.

**Why:** row-level security trusts `app.tenant_id`. If any file could open a transaction and set it, any file could set the wrong company. `src/db/tenant.ts` (`forTenant`, `withTenant`) sets it from the verified token for every tool. `src/db/router.ts` (`placementOf`) sets it the same way to read the company's own row of the `tenants` table. A savepoint inside a `forTenant` transaction is allowed: it is not a new transaction. Other settings, such as `hnsw.iterative_scan` for search by meaning, are not the tenant and are allowed anywhere.

### Rule 2: tenant names and Durable Object names

- **2a.** Only `src/tenant/names.ts` builds a name that starts with `org:` or `org_` (Durable Object names, Workflow instance ids).
- **2c.** Only `src/state/user-state-client.ts` gets a Durable Object by name (`getByName`, `idFromName`).
- **2d.** There, every name comes from `tenantObjectName()`, `userObjectName()` or `companyObjectName()`.

**Why:** a name built by hand can leave the company out, or take it from tool input. With one builder, every object is per company by construction. (Rule 2b, for KV keys, went with the KV cache: Stockroom Inventory keeps no KV.)

### Rule 3: only one module reads secrets

- **3.** Only `src/secrets.ts` reads a secret from `env` (any binding whose name holds `SECRET`, `KEY`, `TOKEN` or `PASSWORD`).

**Why:** a secret read in one place can be reviewed in one place, and can't drift into a log line or a tool result unseen. Code that needs a secret calls `authSecret()` or `confirmationKey()`.

### Rule 4: which folders may import which

- **4a.** Only `src/db/client.ts` imports the database driver `pg` as code. Data modules may `import type` from it, since a type opens no connection.
- **4b.** `src/tools/`, `src/widgets/` and `widgets/src/` never import `pg` at all, not even its types, and never import `src/db/client`. A tool reaches Neon only through `forTenant`. The connection type it needs is `DbClient`, from `src/db/tenant.ts`.
- **4c.** `widgets/src/` imports from the server only `src/schemas/` (pure code), and never `cloudflare:workers`. A widget runs in the user's browser, so it must never pull in server code or a binding.
- **4d.** `src/db/`, `src/tenant/` and `src/schemas/` never import `src/tools/`. They sit below the tools; an import upwards would let a tool's change break the tenant layer.

### Rule 5: no tool input names a company or user

- **5.** No Zod field named `orgId`, `userId`, `org_id`, `user_id`, `company_id`, `companyId`, `tenant_id` or `tenantId` in `src/tools/` or `src/schemas/`.

**Why:** the company and user come only from the verified token. A field a client fills in is a field an attacker fills in. The tenant envelope a Workflow run carries is built from the token in `src/tenant/names.ts`, outside these folders.

## Rules checked by the tests

These need more than a line search (reading a whole file, or a list of tools), so they live in `test/architecture.test.ts`:

- Only `src/state/` touches the `USER_STATE` binding.
- Only `src/approval/client.ts` touches the `PO_APPROVAL` binding. Written down here but not yet checked in `test/architecture.test.ts`: adding the check is its own commit (a rule never changes with the code it governs).
- Only `src/db/` imports the database connection.
- Only `src/tenant/`, `src/auth/` and `src/index.ts` touch `authInfo` or the token's claims.
- Tools and business logic never read the tier, the database or a Hyperdrive binding.
- Every tool that touches Neon goes through `forTenant`.
- Only `src/index.ts` reads the bearer token, and nothing forwards it.
- Every tool declares its scope with `requireScopes`.

## What no rule here catches

A search sees spelling, not meaning. The script's top comment lists its blind spots: aliases, strings built in pieces, code that breaks a rule through a helper, and behaviour at run time. That last kind (row-level security on, every query filtered by company, the right ids given to the name helpers) is proved by the tenancy, isolation and two-user tests, not by this page.

## Changes to the rules

| When | Change | Why |
| --- | --- | --- |
| Step 21, instruction 3 | Removed rule 2b (KV keys from `tenantKey`), the test rules for `COMPANY_USAGE`, `ORDER_IMPORTS`, `EVENTS` and `SALES_REPORT`, rule 4c's `src/reports/progress.ts` exception and its canary, and rule 5's two allowed files | The capstone design (NOTES.md) leaves out the KV cache, queues, events, sales reports and billing, so the code those rules governed is gone. No rule was loosened for code that still exists |
