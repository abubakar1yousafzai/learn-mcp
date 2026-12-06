import { env } from "cloudflare:workers";
import { Client } from "pg";

// The test run's branch as the OWNER role, for test code only: seeding a
// company, reading schema_migrations, and the migration runner's own tests,
// none of which the connector role is allowed to do. The Worker's code never
// sees this binding; it connects as stockroom_app through HYPERDRIVE.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_OWNER_DATABASE_URL: string;
      TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
    }
  }
}

export async function withOwnerDb<T>(work: (db: Client) => Promise<T>): Promise<T> {
  return ownerClient(env.TEST_OWNER_DATABASE_URL, work);
}

// The enterprise project's run branch as the owner (HYPERDRIVE_ENTERPRISE_1's
// database): to seed an enterprise company and to check where rows landed.
export async function withEnterpriseOwnerDb<T>(work: (db: Client) => Promise<T>): Promise<T> {
  return ownerClient(env.TEST_ENTERPRISE_OWNER_DATABASE_URL, work);
}

async function ownerClient<T>(connectionString: string, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error(`Owner connection error: ${error.message}`));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
