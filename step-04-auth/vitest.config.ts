import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `npm run dev` and `npm run deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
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
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    // The first tests start workerd and local KV from cold, which can pass
    // vitest's 5 s default on a slow machine.
    testTimeout: 30_000,
  },
});
