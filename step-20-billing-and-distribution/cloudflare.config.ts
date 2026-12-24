import { bindings, defineConfig, exports, triggers } from "cf/config";
// The Worker's main module, imported as a module (not a path) so cf's
// generated types know its exports: the default handler and UserState.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import type { EventMessage } from "./src/schemas/events.ts";
import type { ImportMessage } from "./src/schemas/imports.ts";

// This Worker's configuration for the Cloudflare CLI (cf 1.0). Made from the
// step 11 wrangler.jsonc with `cf migrate` in step 12, finished by hand, then
// copied to step 13, step 14, step 15, step 16, step 17, step 18, step 19 and then step 20, each with its own Worker name
// and resources. From step 14 the steps deploy to a second Cloudflare account
// (the first one reached the Workers Free limit of 10 D1 databases). The D1,
// KV and Hyperdrive ids below are step 20's own, filled in once each is
// created.
//
// Two things wrangler.jsonc held are not here, because the Vite bundler
// (vite.config.mts) builds the Worker now:
// - the "zod/v4" -> "zod" alias is `resolve.alias` in vite.config.mts (and in
//   vitest.config.ts for the tests);
// - Wrangler's Text rule for .md files is gone: the skill files and the
//   widget pages are imported with Vite's `?raw` suffix, which gives the
//   file's text as a string.
//
// Secrets are declared here (bindings.secret) but never written here. A new
// Worker gets them with its first deploy (npm run deploy:production:first, from
// the git-ignored .env.deploy), and later changes are made with
// `npx cf workers secrets update <NAME>`, which you run yourself.
// Locally they come from .dev.vars.
// ---- Environments ---------------------------------------------------------
//
//   mode                    where it runs          what it uses
//   development (cf dev),   your laptop            production's shape with local
//   test (Vitest)                                  simulations: local D1, KV, queues,
//                                                  Durable Object and Workflow; Neon
//                                                  step-20-dev through .env
//   production (cf build    learn-mcp-step-20      the resources below
//   and cf deploy default)
//
// Step 18 also had a staging environment. Steps 19 and 20 have none: the Free plan has
// no room for its Hyperdrive configs and cron trigger. To add one back, add an
// ENVIRONMENTS entry with its own resources and a case at the end of this file.
//
// Every name built from the Worker name (D1, queues, Workflow, the Durable
// Object's worker) comes from the entry. The ids are not secrets.
type Environment = {
  /** The Worker's name. Queue, Workflow and D1 names are built from it. */
  name: string;
  /** The public origin: Better Auth's issuer and the MCP resource URL. */
  authUrl: string;
  /** The D1 sign-in database, named <name>-auth. */
  d1Id: string;
  /** CONFIG_CACHE, the KV cache of company settings. */
  kv: string;
  /** Hyperdrive configs (query caching off) for the shared and enterprise databases. */
  hyperdrive: string;
  hyperdriveEnterprise1: string;
  /** Custom domains on a zone you own on this account. None yet. */
  domains: string[];
};

const ENVIRONMENTS = {
  production: {
    name: "learn-mcp-step-20",
    authUrl: "https://learn-mcp-step-20.fde-bootcamp-1-2.workers.dev",
    d1Id: "8c0293bd-c91d-4b46-b1a8-b38a0b3e91ce",
    kv: "8523bb2381dc416bba7f5c4a8fffcff2",
    // learn-mcp-step-20-db and learn-mcp-step-20-db-enterprise-1 (Neon step-20).
    hyperdrive: "2eb84e101a914718a4123e56ebcf949d",
    hyperdriveEnterprise1: "9182a8b4db1546739408606104e7a6e5",
    // No custom domain: fde-bootcamp-1-2.workers.dev is Cloudflare's free
    // subdomain. With a domain of your own on this account, add for example
    // "mcp.example.com" here, set authUrl to "https://mcp.example.com", deploy,
    // and reconnect Claude and ChatGPT (tokens name the old URL).
    domains: [],
  },
} satisfies Record<string, Environment>;

// The whole Worker for one environment. One builder for every mode, so a
// binding added later is added to all of them and can't drift.
function workerFor(e: Environment) {
  return {
    worker: {
      name: e.name,
      // The day this step was created, in UTC. No nodejs_compat flag: Node.js
      // compatibility is on by default for dates from 2026-08-04.
      // Step 20 was created on 2026-12-23, but the workerd binary pinned in
      // package-lock.json (1.20261203.1, used by the tests and cf dev) supports
      // dates only up to 2026-12-17, so a later date fails the test runtime.
      // Move it forward when the pinned packages are updated.
      compatibilityDate: "2026-12-17",
      entrypoint,
      // Every environment is served on its workers.dev URL. A custom domain
      // (a zone you own on this account) goes in its ENVIRONMENTS entry.
      workersDev: true,
      domains: e.domains,
      // Step 17: Workers Logs and traces (OBSERVABILITY.md). Every request is
      // logged and traced while Stockroom is small; lower the sampling rates
      // (0 to 1) when traffic grows, since stored logs and traces count toward
      // the account's observability usage. Traces are kept for seven days.
      observability: {
        enabled: true,
        logs: {
          enabled: true,
          headSamplingRate: 1,
          invocationLogs: true,
        },
        traces: {
          enabled: true,
          headSamplingRate: 1,
        },
      },
      env: {
        // This Worker's public origin. Better Auth builds its issuer, endpoint
        // and MCP resource URLs from it. .dev.vars overrides it with
        // http://localhost:8787 for local dev.
        BETTER_AUTH_URL: bindings.text(e.authUrl),
        // Company identity providers Stockroom has approved for SSO, as a
        // comma-separated list of https origins. Empty: no company SSO yet.
        SSO_IDP_ORIGINS: bindings.text(""),
        // Which embedder src/ai/embed.ts uses: "workers-ai" (bge-m3, the real
        // model) or "test" (test-lexicon-v1, a fixed word list with no network,
        // for unit tests and CI). Passages and questions must come from the same
        // one, so every stored embedding records its model's name.
        EMBEDDINGS: bindings.text("workers-ai"),
        // Write-tool calls one user may make per minute, across every chat and
        // client (src/state/user-state.ts). The tests raise it (vitest.config.ts).
        WRITE_LIMIT_PER_MINUTE: bindings.text("20"),
        // Step 16: read-tool calls and other /mcp requests (resources, skills,
        // events, tasks) one user may make per minute. The tests raise it too.
        READ_LIMIT_PER_MINUTE: bindings.text("60"),
        // Step 20: multiplies every plan's monthly credits. Always 1 in a
        // deployed Worker; the tests raise it (vitest.config.ts), because the
        // suites call tools far more often than a real company would.
        PLAN_CREDIT_SCALE: bindings.text("1"),

        // Signs Better Auth's sessions and OAuth state. A secret: declared here
        // so it gets a type and a warning when missing, never given a value.
        // No database secret: the Worker reaches Neon through Hyperdrive.
        BETTER_AUTH_SECRET: bindings.secret(),
        // Step 16: the HMAC key that seals confirmations (src/tools/confirm.ts).
        // At least 32 bytes; its own key, so rotating it never signs anyone out.
        CONFIRMATION_HMAC_KEY: bindings.secret(),
        // Step 20: Stripe, in TEST MODE only (src/billing/). The secret API key
        // (sk_test_...) creates Checkout sessions; the webhook signing secret
        // (whsec_...) proves a webhook came from Stripe. Set both yourself with
        // `npx cf workers secrets update <NAME>`, never in a file.
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),

        // Better Auth's database: users, sessions, companies, members and OAuth
        // clients and tokens. Auth data only; business data is in Neon.
        // Created with `npx cf d1 create learn-mcp-step-20-auth`. Its migration
        // files are in ./migrations, the default folder of
        //   npx cf d1 migrations apply <database id> --local   (then without --local)
        AUTH_DB: bindings.d1({
          name: `${e.name}-auth`,
          id: e.d1Id,
        }),

        // Business data: Neon's step-20 branch (production), through Hyperdrive,
        // as the connector role stockroom_app, on the DIRECT host (no -pooler):
        // Hyperdrive is the pool.
        // Query caching is OFF (created with --caching-disabled): Hyperdrive
        // keys a cached answer on the SQL text and its parameters, not on
        // app.tenant_id, so a query that leans on row-level security would look
        // the same for two companies and could be served to the wrong one.
        // Writes also never purge the cache, so a new order would be missing for
        // up to a minute.
        // The id is not a secret; the password lives only in Hyperdrive.
        // Locally, `npm run dev` uses
        // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from .env
        // (git-ignored) instead: step-20-dev, as stockroom_app.
        HYPERDRIVE: bindings.hyperdrive({
          id: e.hyperdrive,
        }),
        // The dedicated database of one enterprise company, in its own Neon
        // project (TENANCY.md), with its own Hyperdrive config
        // (learn-mcp-step-20-db-enterprise-1, caching off). Which company uses
        // it is a row in the tenants table; every database is listed in
        // db/databases.ts.
        HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
          id: e.hyperdriveEnterprise1,
        }),

        // A cache of each company's settings and playbook (the source of truth
        // is Neon). Keys always come from tenantKey(), e.g. org:<orgId>:settings,
        // so two companies can never share an entry. Entries live 60 seconds and
        // are deleted when an admin changes them.
        CONFIG_CACHE: bindings.kv({
          id: e.kv,
        }),

        // Per-user state (step 11): one UserState object per signed-in user in
        // one company, named org:<orgId>:user:<userId> by
        // src/state/user-state-client.ts. The class is this Worker's own export
        // (see exports below).
        USER_STATE: bindings.durableObject({
          worker: e.name,
          exportName: "UserState",
        }),
        // Step 20: one CompanyUsage object per company, named org:<orgId> by
        // src/state/company-usage-client.ts: this month's credits used, and a
        // short-lived copy of the company's plan.
        COMPANY_USAGE: bindings.durableObject({
          worker: e.name,
          exportName: "CompanyUsage",
        }),

        // Workers AI, for embeddings: src/ai/embed.ts calls @cf/baai/bge-m3,
        // which turns text into 1,024 numbers. No key in the Worker: the binding
        // is authorised by the account the Worker is deployed to. The tests
        // never call it (vitest.config.ts sets EMBEDDINGS to "test").
        AI: bindings.ai({}),

        // Background bulk imports (step 12), the producer side: the
        // bulk_import_orders tool puts the CSV's rows on this queue in
        // messages of 50 with env.ORDER_IMPORTS.sendBatch(), then answers at
        // once. Created with
        //   npx cf queues create --queue-name learn-mcp-step-20-order-imports
        // The step number is in the name on purpose: a queue has one consumer,
        // so a later step that copied this config with the same name would
        // take this step's messages.
        // Typed with the message schema (src/schemas/imports.ts), so a send
        // with the wrong shape fails the typecheck.
        ORDER_IMPORTS: bindings.queue<ImportMessage>({
          name: `${e.name}-order-imports`,
        }),

        // Events (step 15), the producer side: after a transaction that wrote
        // events to the outbox commits, src/events/publish.ts sends one small
        // message ("this company has events to deliver") here, and the tool
        // answers at once. The consumer (triggers below) delivers them, so a
        // slow webhook never holds up create_order. Created with
        //   npx cf queues create --queue-name learn-mcp-step-20-events
        // Only src/events/ may touch this binding (test/architecture.test.ts).
        EVENTS: bindings.queue<EventMessage>({
          name: `${e.name}-events`,
        }),

        // Sales reports (step 13): the binding tools use to start a
        // generate_sales_report run (SALES_REPORT.create), look one up (.get)
        // and send it the approval event (instance.sendEvent). The Workflow is
        // this Worker's own SalesReportWorkflow export (see exports below), so
        // no other resource has to be created first: deploying creates it.
        // Only src/reports/ may touch this binding (test/architecture.test.ts).
        SALES_REPORT: bindings.workflow({
          name: `${e.name}-sales-report`,
          worker: e.name,
          exportName: "SalesReportWorkflow",
        }),
      },
      triggers: [
        // The consumer side: Cloudflare calls this Worker's queue() handler
        // (src/index.ts) with batches from the order-imports queue.
        triggers.queue({
          name: `${e.name}-order-imports`,
          // Up to 5 messages (250 rows) per call. Each row is one small step
          // in a database transaction, so a call stays well inside the
          // Worker's CPU and time limits, and a retry repeats little work.
          maxBatchSize: 5,
          // Or after 5 seconds, whichever comes first, so a small import
          // doesn't wait for a full batch.
          maxBatchTimeout: 5,
          // A message that keeps failing (the database is down) is tried 5
          // times, then moved to the dead-letter queue instead of being lost.
          maxRetries: 5,
          // Wait 30 seconds before each retry, so a database blip has time to
          // pass. The handler can ask for longer with msg.retry({ delaySeconds }).
          retryDelay: 30,
          // Where messages go after maxRetries. Created with
          //   npx cf queues create --queue-name learn-mcp-step-20-order-imports-dlq
          // Its own consumer (below) marks their rows failed, so the import
          // still finishes. Without a consumer they would sit there until the
          // queue's retention ran out (four days by default; 24 hours, the
          // most, on Workers Free), then be deleted.
          deadLetterQueue: `${e.name}-order-imports-dlq`,
          // At most 2 batches at once. Imports for one company take that
          // company's order-number lock, so more would mostly wait, and it
          // keeps Hyperdrive connections free for /mcp calls.
          maxConcurrency: 2,
        }),
        // The dead-letter queue's consumer, the same queue() handler: it tells
        // the two apart by batch.queue. It writes no orders, only marks each
        // row of a given-up message failed with a reason and finishes the
        // import. Its own few retries cover a database blip; it has no
        // dead-letter queue of its own.
        triggers.queue({
          name: `${e.name}-order-imports-dlq`,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 60,
          maxConcurrency: 1,
        }),
        // Events (step 15), the consumer side: reads the company's undelivered
        // events from its outbox and sends them to its subscribers' webhooks
        // (src/events/consume.ts). One batch at a time, so one company's
        // events go out in order and two messages rarely overlap.
        triggers.queue({
          name: `${e.name}-events`,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          // The consumer itself gives up on a failing webhook after 4 tries;
          // these retries are for Neon or D1 being unreachable.
          maxRetries: 5,
          retryDelay: 30,
          // Created with
          //   npx cf queues create --queue-name learn-mcp-step-20-events-dlq
          // Its consumer only logs: the events are still unpublished in the
          // outbox, so the sweeper starts their delivery again.
          deadLetterQueue: `${e.name}-events-dlq`,
          maxConcurrency: 1,
        }),
        triggers.queue({
          name: `${e.name}-events-dlq`,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 60,
          maxConcurrency: 1,
        }),
        // The outbox sweeper (src/events/sweep.ts): finds events still
        // undelivered a minute after their commit (their queue message was
        // lost) and sends a message for them. Every 30 minutes, not every
        // minute as in steps 15 to 18: each run queries Neon, and a query a
        // minute never lets the database scale to zero, which uses up the Free
        // plan's monthly compute. Normal events still go out at once through
        // the queue; only one whose message was lost waits for the sweeper.
        triggers.scheduled({ schedule: "*/30 * * * *" }),
      ],
      exports: {
        // The UserState Durable Object class, with SQLite storage (the only
        // kind on Workers Free). This replaces wrangler.jsonc's `migrations`
        // list: a later rename or delete is a change to this entry
        // (state: "renamed" or "deleted"), never a new tag.
        UserState: exports.durableObject({
          storage: "sqlite",
        }),
        // Step 20: a new class, so a new entry; UserState is unchanged.
        CompanyUsage: exports.durableObject({
          storage: "sqlite",
        }),
        // The generate_sales_report Workflow (src/reports/workflow.ts). `name`
        // is its identity in the account: its runs and their saved step results
        // are kept under it, so it never changes. The step number is in it for
        // the same reason as the queue names: a later step that copied this
        // config must not share this step's runs.
        SalesReportWorkflow: exports.workflow({
          name: `${e.name}-sales-report`,
        }),
      },
    },
};
}

export default defineConfig(({ mode }) => {
  switch (mode) {
    // cf build and cf deploy default to production. Commands that don't build
    // (cf workers types, cf d1, cf workers secrets) leave the mode undefined,
    // so it means production too.
    case "production":
    case undefined:
    // Local dev and the tests use production's names with local simulations
    // (nothing remote), so the local D1 state and the queue names in the
    // tests stay as they were.
    case "development":
    case "test":
      return workerFor(ENVIRONMENTS.production);
    default:
      // Any other mode, such as a typo, must never fall through to production.
      throw new Error(`Unknown mode "${mode}". Use production, development or test.`);
  }
});
