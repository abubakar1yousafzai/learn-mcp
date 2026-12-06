import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `npm run dev` and `npm run deploy`.
export default defineConfig({
  plugins: [
    // `inject` reads what test/global-setup.ts provided. This function runs
    // after that setup, once the run's own Neon branch exists.
    cloudflareTest(async ({ inject }) => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Better Auth's tables, applied to the test D1 database by
          // test/apply-migrations.ts before any test runs.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // Fixed test values, so the tests never depend on (or read) your
          // .dev.vars, and run the same on any machine or in CI.
          BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
          BETTER_AUTH_URL: "http://localhost:8787",
          // One made-up IdP the tests may register (never contacted).
          SSO_IDP_ORIGINS: "https://idp.example.com",
          // The run's branch as the owner, for test code only (seeding, and
          // checking what the connector can't do). The Worker's own code
          // never reads it.
          TEST_OWNER_DATABASE_URL: inject("testOwnerUrl"),
        },
        // The Worker's HYPERDRIVE binding leads to the Neon branch made for
        // this run, as stockroom_app, exactly as production connects. Never
        // your step-06 or step-06-dev branch.
        hyperdrives: {
          HYPERDRIVE: inject("testConnectorUrl"),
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
    // default on a slow machine.
    testTimeout: 30_000,
    // beforeAll hooks sign up users and seed companies over the network.
    hookTimeout: 60_000,
  },
});
