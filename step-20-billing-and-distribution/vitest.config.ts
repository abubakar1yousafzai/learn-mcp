import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `npm run dev` and `npm run deploy`.
export default defineConfig({
  // The same alias as vite.config.mts: one Zod for "zod" and "zod/v4".
  resolve: {
    alias: { "zod/v4": "zod" },
  },
  plugins: [
    // `inject` reads what test/global-setup.ts provided. This function runs
    // after that setup, once the run's own Neon branch exists.
    cloudflareTest(async ({ inject }) => ({
      // The Worker's bindings, from cloudflare.config.ts.
      config: true,
      // Never reach real Cloudflare services from a test: the AI binding is
      // not proxied to Workers AI, so tests need no network for it and no
      // Cloudflare login, and run the same in CI. Embeddings come from the
      // test embedder instead (EMBEDDINGS below).
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Better Auth's tables, applied to the test D1 database by
          // test/apply-migrations.ts before any test runs.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // Fixed test values, so the tests never depend on (or read) your
          // .dev.vars, and run the same on any machine or in CI.
          BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
          BETTER_AUTH_URL: "http://localhost:8787",
          // Made at random for each run by test/global-setup.ts, so no
          // confirmation key is written in any file.
          CONFIRMATION_HMAC_KEY: inject("testConfirmationKey"),
          // Step 20: never real Stripe keys. No test calls Stripe's API; the
          // webhook tests sign their own fake events with this made-up
          // secret (test/stripe-webhook.test.ts).
          STRIPE_SECRET_KEY: "sk_test_not_a_real_key_tests_never_call_stripe",
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_not_a_real_signing_secret",
          // One made-up IdP the tests may register (never contacted).
          SSO_IDP_ORIGINS: "https://idp.example.com",
          // test-lexicon-v1 (src/ai/test-embedder.ts): fixed numbers, no
          // network. Overrides "workers-ai" from cloudflare.config.ts.
          EMBEDDINGS: "test",
          // The suites make far more than 20 writes per user per minute on
          // purpose (every tool, both ways). The rate-limit tests fill the
          // window to this number themselves (test/write-limit.test.ts).
          WRITE_LIMIT_PER_MINUTE: "1000",
          // The same for reads (step 16); test/rate-limits.test.ts fills it.
          READ_LIMIT_PER_MINUTE: "1000",
          // Step 20: every plan's credits times 1000 (Free 500,000), so no
          // suite runs out. The billing tests fill a company's month
          // themselves, from the limit get_my_plan reports.
          PLAN_CREDIT_SCALE: "1000",
          // The run's branch as the owner, for test code only (seeding, and
          // checking what the connector can't do). The Worker's own code
          // never reads it.
          TEST_OWNER_DATABASE_URL: inject("testOwnerUrl"),
          // The same, for the enterprise project's run branch.
          TEST_ENTERPRISE_OWNER_DATABASE_URL: inject("testEnterpriseOwnerUrl"),
        },
        // The Worker's Hyperdrive bindings lead to the Neon branches made for
        // this run (one per project), as stockroom_app, exactly as production
        // connects. Never your step-20 or step-20-dev branches.
        hyperdrives: {
          HYPERDRIVE: inject("testConnectorUrl"),
          HYPERDRIVE_ENTERPRISE_1: inject("testEnterpriseConnectorUrl"),
        },
      },
    })),
  ],
  test: {
    // Makes the run's Neon branch before the tests and deletes it after.
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // The first tests start workerd from cold, and a new Neon branch's
    // compute can take a few seconds to wake, which can pass vitest's 5 s
    // default on a slow machine. 60 s since step 7: every request now also
    // reads the tenants table, and in tests each connection goes straight
    // from this machine to Neon with a fresh TLS handshake (deployed, it is
    // Hyperdrive's warm pool), so tests that make many calls run longer.
    testTimeout: 60_000,
    // beforeAll hooks sign up users and seed companies over the network.
    hookTimeout: 60_000,
  },
});
