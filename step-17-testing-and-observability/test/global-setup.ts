import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { Client } from "pg";
import type { TestProject } from "vitest/node";
import { migrate } from "../db/migrate.ts";
import { readMigrationFiles } from "../db/read-migrations.ts";

// Runs once, in Node, before any test (and its teardown once after them all).
//
// The tests need a real Postgres, because a mock can't catch a wrong SQL
// statement. So every run makes its own Neon branch, applies the migrations
// to it as the owner with the same runner `npm run db:migrate` uses, gives
// the connector role stockroom_app a random password there, hands the Worker
// a Hyperdrive binding that connects as stockroom_app, and deletes the branch
// at the end. The tests never touch your step-17 or step-17-dev branches.
//
// It does that twice, at the same time: once in the shared project (the
// HYPERDRIVE binding) and once in the enterprise company's own project
// (HYPERDRIVE_ENTERPRISE_1), so the tests can prove the router sends each
// company to the right database.
//
// Each branch is made from its project's default branch, which must stay
// empty, so every run also proves the migrations work on a fresh database.
//
// CI takes a second road (step 17): when TEST_POSTGRES_URL is set (a
// superuser on a throwaway Postgres, the CI job's service container), the
// two databases are made on that server instead of as Neon branches. Every
// test still runs against real Postgres with pgvector, but no query crosses
// the internet, so a dropped Neon connection can't fail a CI run, and CI
// needs no Neon secrets. Local runs keep using Neon branches.

declare module "vitest" {
  export interface ProvidedContext {
    // The run's branch as stockroom_app: the Worker's HYPERDRIVE binding.
    testConnectorUrl: string;
    // The run's branch as the owner: only test code uses it (seeding, and
    // checks the connector isn't allowed to make).
    testOwnerUrl: string;
    // The same two, for the enterprise project's run branch
    // (HYPERDRIVE_ENTERPRISE_1).
    testEnterpriseConnectorUrl: string;
    testEnterpriseOwnerUrl: string;
    // The migration files the setup applied, in order.
    migrationNames: string[];
    // A fresh random CONFIRMATION_HMAC_KEY for this run (32 bytes, base64).
    testConfirmationKey: string;
  }
}

const API = "https://console.neon.tech/api/v2";
const BRANCH_PREFIX = "test-run-";
// A run that crashed can't delete its branch; the next run deletes it once
// it is this old, so branches never pile up (the free plan allows 10).
const STALE_AFTER_MS = 60 * 60 * 1000;

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // The API key and project ids live in .env.test (git-ignored), never in
  // .dev.vars, so the API key is never a binding of the Worker.
  if (existsSync(".env.test")) process.loadEnvFile(".env.test");
  const files = await readMigrationFiles();
  const local = process.env.TEST_POSTGRES_URL;
  const { shared, enterprise, teardown } = local ? await localDatabases(local, files) : await neonDatabases(files);

  // The Vitest plugin insists on a local string for every Hyperdrive binding when it
  // reads cloudflare.config.ts for the tests; vitest.config.ts passes the same ones.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = shared.connectorUrl;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1 = enterprise.connectorUrl;
  project.provide("testConnectorUrl", shared.connectorUrl);
  project.provide("testOwnerUrl", shared.ownerUrl);
  project.provide("testEnterpriseConnectorUrl", enterprise.connectorUrl);
  project.provide("testEnterpriseOwnerUrl", enterprise.ownerUrl);
  project.provide("migrationNames", files.map((file) => file.name));
  project.provide("testConfirmationKey", randomBytes(32).toString("base64"));

  return teardown;
}

type TestDatabase = { connectorUrl: string; ownerUrl: string; teardown: () => Promise<void> };
type TestDatabases = { shared: TestDatabase; enterprise: TestDatabase; teardown: () => Promise<void> };

// The usual road: one Neon branch in each project, made at the same time.
async function neonDatabases(files: Awaited<ReturnType<typeof readMigrationFiles>>): Promise<TestDatabases> {
  const apiKey = process.env.NEON_API_KEY;
  const projectId = process.env.NEON_PROJECT_ID;
  const enterpriseProjectId = process.env.NEON_ENTERPRISE_PROJECT_ID;
  if (!apiKey || !projectId || !enterpriseProjectId) {
    throw new Error(
      "The tests need their own Neon branches. Copy the .env.test part of .env.example to .env.test and fill in " +
        "NEON_API_KEY, NEON_PROJECT_ID and NEON_ENTERPRISE_PROJECT_ID (or set TEST_POSTGRES_URL to a throwaway Postgres).",
    );
  }

  const results = await Promise.allSettled([
    testDatabase(apiKey, projectId, files),
    testDatabase(apiKey, enterpriseProjectId, files),
  ]);
  const teardowns = results.flatMap((result) => (result.status === "fulfilled" ? [result.value.teardown] : []));
  const teardown = async () => {
    await Promise.all(teardowns.map((down) => down()));
  };
  const failed = results.find((result) => result.status === "rejected");
  if (failed) {
    await teardown();
    throw failed.reason;
  }
  const [shared, enterprise] = results.map((result) => (result as PromiseFulfilledResult<TestDatabase>).value) as [
    TestDatabase,
    TestDatabase,
  ];
  return { shared, enterprise, teardown };
}

// The CI road: two fresh databases on a throwaway Postgres server, reached
// as a superuser through TEST_POSTGRES_URL. The roles copy Neon's, so the
// tests see what production sees:
//   neondb_owner   owns each database, runs the migrations, has BYPASSRLS
//                  (on Neon it gets that from neon_superuser) and CREATEROLE
//                  (migration 0005 makes the connector role);
//   stockroom_app  made by migration 0005, the Worker's role.
// Roles belong to the whole server, not to one database, so the two
// databases are migrated one after the other (0005 must not run twice at
// once) and share one random password per role.
async function localDatabases(
  superuserUrl: string,
  files: Awaited<ReturnType<typeof readMigrationFiles>>,
): Promise<TestDatabases> {
  const ownerPassword = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  const connectorPassword = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const names = [`test_shared_${stamp}`, `test_enterprise_${stamp}`] as const;

  const urlFor = (user: string, password: string, database: string) => {
    const url = new URL(superuserUrl);
    url.username = user;
    url.password = password;
    url.pathname = `/${database}`;
    return url.toString();
  };
  const asSuperuser = async <T>(database: string, work: (client: Client) => Promise<T>): Promise<T> => {
    const url = new URL(superuserUrl);
    url.pathname = `/${database}`;
    const client = new Client({ connectionString: url.toString() });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };

  const made: string[] = [];
  const teardown = async () => {
    await asSuperuser("postgres", async (client) => {
      for (const name of made) await client.query(`drop database if exists ${name} with (force)`);
    });
  };

  try {
    // The literals are safe: the names are built above from digits, and the
    // passwords are base64url. CREATE ROLE and ALTER ROLE take no parameters.
    await asSuperuser("postgres", async (client) => {
      const { rowCount } = await client.query("select 1 from pg_roles where rolname = 'neondb_owner'");
      if (rowCount === 0) await client.query("create role neondb_owner login createrole bypassrls");
      await client.query(`alter role neondb_owner with password '${ownerPassword}'`);
      for (const name of names) {
        await client.query(`create database ${name} owner neondb_owner`);
        made.push(name);
      }
    });

    for (const name of names) {
      // pgvector is a trusted extension, but making it as the superuser keeps
      // this from depending on that; migration 0010 then finds it there.
      await asSuperuser(name, (client) => client.query("create extension if not exists vector"));
      const owner = new Client({ connectionString: urlFor("neondb_owner", ownerPassword, name) });
      await owner.connect();
      try {
        await migrate(owner, files);
      } finally {
        await owner.end();
      }
    }

    await asSuperuser("postgres", (client) => client.query(`alter role stockroom_app with password '${connectorPassword}'`));
  } catch (error) {
    await teardown();
    throw error;
  }

  const database = (name: string): TestDatabase => ({
    connectorUrl: urlFor("stockroom_app", connectorPassword, name),
    ownerUrl: urlFor("neondb_owner", ownerPassword, name),
    teardown: async () => {},
  });
  return { shared: database(names[0]), enterprise: database(names[1]), teardown };
}

// One project's branch for this run: made, migrated, given a connector
// password. Deleted again if anything here fails.
async function testDatabase(
  apiKey: string,
  projectId: string,
  files: Awaited<ReturnType<typeof readMigrationFiles>>,
): Promise<TestDatabase> {
  const neon = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${API}/projects/${projectId}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`Neon API ${method} ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  };

  // Clean up after any earlier run that crashed.
  const { branches } = await neon<{ branches: { id: string; name: string; created_at: string }[] }>("GET", "/branches");
  for (const old of branches) {
    if (old.name.startsWith(BRANCH_PREFIX) && Date.now() - Date.parse(old.created_at) > STALE_AFTER_MS) {
      await neon("DELETE", `/branches/${old.id}`);
    }
  }

  // A new branch from the default branch, with its own compute.
  const created = await neon<{
    branch: { id: string; name: string };
    operations: { id: string }[];
    connection_uris?: { connection_uri: string }[];
  }>("POST", "/branches", {
    branch: { name: `${BRANCH_PREFIX}${new Date().toISOString().replace(/[:.]/g, "-")}` },
    endpoints: [{ type: "read_write" }],
  });
  const branchId = created.branch.id;
  const connectorPassword = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  const teardown = async () => {
    await neon("DELETE", `/branches/${branchId}`);
  };

  try {
    const connectionUri = created.connection_uris?.[0]?.connection_uri;
    if (!connectionUri) throw new Error("Neon made the branch but returned no connection string.");

    // Wait until Neon has finished making the branch and starting its compute.
    for (const { id } of created.operations) {
      for (let tries = 0; ; tries++) {
        const { operation } = await neon<{ operation: { status: string } }>("GET", `/operations/${id}`);
        if (operation.status === "finished") break;
        if (["failed", "error", "cancelled"].includes(operation.status) || tries > 60) {
          throw new Error(`Neon could not prepare the test branch (operation ${operation.status}).`);
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    const client = new Client({ connectionString: connectionUri });
    client.on("error", (error) => console.error(`Test database connection error: ${error.message}`));
    await client.connect();
    try {
      const { rows } = await client.query<{ found: string | null }>("select to_regclass('public.schema_migrations') as found");
      if (rows[0]?.found) {
        throw new Error(
          `The default branch of Neon project ${projectId} already has migrations on it. The tests branch from it, so ` +
            "keep it empty: run db:migrate only on the step-17 and step-17-dev branches.",
        );
      }
      await migrate(client, files);
      // Migration 0005 made the role with no password (the file is public).
      // A fresh random one per run, never written anywhere. Base64url keeps
      // it safe inside the SQL literal and the URL. ALTER ROLE takes no
      // parameters, hence the literal.
      await client.query(`alter role stockroom_app with password '${connectorPassword}'`);
    } finally {
      await client.end();
    }

    const connectorUrl = new URL(connectionUri);
    connectorUrl.username = "stockroom_app";
    connectorUrl.password = connectorPassword;
    return { connectorUrl: connectorUrl.toString(), ownerUrl: connectionUri, teardown };
  } catch (error) {
    await teardown();
    throw error;
  }
}
