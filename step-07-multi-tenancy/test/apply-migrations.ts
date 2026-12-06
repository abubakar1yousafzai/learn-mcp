import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables in the test D1 database. Runs before each test
// file; already-applied migrations are skipped, so it is safe to repeat.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    }
  }
}

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
