import { bindings, defineConfig, exports } from "cf/config";
// The Worker's main module, imported as a module (not a path) so cf's
// generated types know its exports: the default handler and UserState.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Stockroom Inventory's configuration for the Cloudflare CLI (cf 1.0). It
// started as a copy of step 20's (the step 21 skeleton) and keeps only what
// the capstone design in NOTES.md uses: the Worker, D1 for sign-in, one
// Hyperdrive for the shared Neon database, Workers AI, and the per-user
// Durable Object and the purchase-order approval Workflow. No KV, queues,
// cron or Stripe. It deploys to its own Cloudflare account (stockroom-inventory).
// Run `cf auth activate third-account .` in this folder first.
//
// The Vite bundler (vite.config.mts) builds the Worker: the "zod/v4" -> "zod"
// alias is `resolve.alias` in vite.config.mts (and in vitest.config.ts for
// the tests), and widget pages are imported with Vite's `?raw` suffix.
//
// Secrets are declared here (bindings.secret) but never written here. A new
// Worker gets them with its first deploy (npm run deploy:staging:first or
// deploy:production:first, from the git-ignored .env.deploy.staging or
// .env.deploy), and later changes are made with
// `npx cf workers secrets update <NAME>` (add --mode staging), which you run yourself.
// Locally they come from .dev.vars.
// ---- Environments ---------------------------------------------------------
//
//   mode                    where it runs          what it uses
//   development (cf dev),   your laptop            production's shape with local
//   test (Vitest)                                  simulations: local D1 and Durable
//                                                  Object; Neon step-21-dev through .env
//   staging                 learn-mcp-step-21-     its own D1, Hyperdrive (Neon
//                           staging                step-21-staging), Durable
//                                                  Object and Workflow
//   production (cf build    learn-mcp-step-21      the resources below
//   and cf deploy default)
//
// Every name built from the Worker name (D1, the Durable Object's worker, the
// Workflow) comes from the entry, so staging can never bind one of
// production's resources. The ids are not secrets.
type Environment = {
  /** The Worker's name. The D1 name is built from it. */
  name: string;
  /** The public origin: Better Auth's issuer and the MCP resource URL. */
  authUrl: string;
  /** The D1 sign-in database, named <name>-auth. */
  d1Id: string;
  /** The Hyperdrive config (query caching off) for the shared Neon database. */
  hyperdrive: string;
  /** Custom domains on a zone you own on this account. None yet. */
  domains: string[];
};

const ENVIRONMENTS = {
  production: {
    name: "learn-mcp-step-21",
    authUrl: "https://learn-mcp-step-21.stockroom-inventory-6aa.workers.dev",
    // learn-mcp-step-21-auth, created with `npx cf d1 create --name learn-mcp-step-21-auth`.
    d1Id: "69c67913-1f99-4d9a-8b5f-d2693f54a01b",
    // learn-mcp-step-21-db (Neon project stockroom-inventory, branch step-21,
    // as stockroom_app, caching off). Created by you with the command in
    // NOTES.md, because the request holds the role's password.
    hyperdrive: "531ceb738b484e81bea3ce932c38f2ba",
    // No custom domain: stockroom-inventory-6aa.workers.dev is Cloudflare's free
    // subdomain. With a domain of your own on this account, add for example
    // "mcp.example.com" here, set authUrl to "https://mcp.example.com", deploy,
    // and reconnect Claude and ChatGPT (tokens name the old URL).
    domains: [],
  },
  staging: {
    name: "learn-mcp-step-21-staging",
    authUrl: "https://learn-mcp-step-21-staging.stockroom-inventory-6aa.workers.dev",
    // learn-mcp-step-21-staging-auth, auth migrations applied.
    d1Id: "7dacc7ec-26f0-4315-8d62-bb58bfec1d2c",
    // learn-mcp-step-21-staging-db (Neon branch step-21-staging, as
    // stockroom_app, caching off). Created by you, because the request holds
    // the role's password.
    hyperdrive: "a52762f7712945318fa4a2563c0169d5",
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
      // Step 21 was created on 2026-12-25, but the workerd binary pinned in
      // package-lock.json (1.20261203.1, used by the tests and cf dev) supports
      // dates only up to 2026-12-17, so a later date fails the test runtime.
      // Move it forward when the pinned packages are updated.
      compatibilityDate: "2026-12-17",
      entrypoint,
      // Every environment is served on its workers.dev URL. A custom domain
      // (a zone you own on this account) goes in its ENVIRONMENTS entry.
      workersDev: true,
      domains: e.domains,
      // Workers Logs and traces. Every request is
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
        // A company's IdP is added here (by you, the operator) before its
        // manager can register it (NOTES.md, "Extras chosen").
        SSO_IDP_ORIGINS: bindings.text(""),
        // Which embedder src/ai/embed.ts uses: "workers-ai" (bge-m3, the real
        // model) or "test" (test-lexicon-v1, a fixed word list with no network,
        // for unit tests and CI). Search by meaning arrives in instruction 6.
        EMBEDDINGS: bindings.text("workers-ai"),
        // Write-tool calls one user may make per minute, across every chat and
        // client (src/state/user-state.ts). The tests raise it (vitest.config.ts).
        WRITE_LIMIT_PER_MINUTE: bindings.text("20"),
        // Read-tool calls and other /mcp requests one user may make per minute.
        // The tests raise it too.
        READ_LIMIT_PER_MINUTE: bindings.text("60"),

        // Signs Better Auth's sessions and OAuth state. A secret: declared here
        // so it gets a type and a warning when missing, never given a value.
        // No database secret: the Worker reaches Neon through Hyperdrive.
        BETTER_AUTH_SECRET: bindings.secret(),
        // The HMAC key that seals confirmations (src/tools/confirm.ts). At
        // least 32 bytes; its own key, so rotating it never signs anyone out.
        CONFIRMATION_HMAC_KEY: bindings.secret(),

        // Better Auth's database: users, sessions, companies, members, SSO
        // providers and OAuth clients and tokens. Auth data only; business data
        // is in Neon. Its migration files are in ./migrations, applied with
        //   npx cf d1 migrations apply <database id> --local   (then without --local)
        AUTH_DB: bindings.d1({
          name: `${e.name}-auth`,
          id: e.d1Id,
        }),

        // Business data: the step-21 branch of the Stockroom Inventory Neon
        // project, through Hyperdrive, as the connector role stockroom_app, on
        // the DIRECT host (no -pooler): Hyperdrive is the pool.
        // Query caching is OFF (created with --caching-disabled): Hyperdrive
        // keys a cached answer on the SQL text and its parameters, not on
        // app.tenant_id, so a query that leans on row-level security would look
        // the same for two companies and could be served to the wrong one.
        // Writes also never purge the cache, so a change would be missing for
        // up to a minute.
        // The id is not a secret; the password lives only in Hyperdrive.
        // Locally, `npm run dev` uses
        // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from .env
        // (git-ignored) instead: step-21-dev, as stockroom_app.
        HYPERDRIVE: bindings.hyperdrive({
          id: e.hyperdrive,
        }),

        // Per-user state: one UserState object per signed-in user in one
        // company, named org:<orgId>:user:<userId> by
        // src/state/user-state-client.ts. The class is this Worker's own export
        // (see exports below).
        USER_STATE: bindings.durableObject({
          worker: e.name,
          exportName: "UserState",
        }),

        // Workers AI, for embeddings (search by meaning, instruction 6):
        // src/ai/embed.ts calls @cf/baai/bge-m3, which turns text into 1,024
        // numbers. No key in the Worker: the binding is authorised by the
        // account the Worker is deployed to. The tests never call it
        // (vitest.config.ts sets EMBEDDINGS to "test").
        AI: bindings.ai({}),

        // The purchase-order approval Workflow (src/approval/workflow.ts): one
        // run per order, started by create_purchase_order and told about every
        // change by the order tools. Only src/approval/client.ts touches it.
        // The Workflow is this Worker's own export (see exports below), so
        // deploying creates it; no resource to make first.
        PO_APPROVAL: bindings.workflow({
          name: `${e.name}-po-approval`,
          worker: e.name,
          exportName: "PurchaseOrderApproval",
        }),
      },
      exports: {
        // The UserState Durable Object class, with SQLite storage (the only
        // kind on Workers Free). A later rename or delete is a change to this
        // entry (state: "renamed" or "deleted"), never a new tag.
        UserState: exports.durableObject({
          storage: "sqlite",
        }),
        // `name` is the Workflow's identity in the account: its runs and
        // their saved step results are kept under it, so it never changes.
        PurchaseOrderApproval: exports.workflow({
          name: `${e.name}-po-approval`,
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
    // (nothing remote), so the local D1 state stays as it was.
    case "development":
    case "test":
      return workerFor(ENVIRONMENTS.production);
    case "staging":
      return workerFor(ENVIRONMENTS.staging);
    default:
      // Any other mode, such as a typo, must never fall through to production.
      throw new Error(`Unknown mode "${mode}". Use production, staging, development or test.`);
  }
});
