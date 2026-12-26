// Picks OWNER connection strings for the database scripts (db:migrate and
// db:tenant).
//
// The owner role (neondb_owner) owns the tables, so only scripts run by you
// use it. The strings live in .env.migrate (git-ignored), loaded by `node
// --env-file-if-exists`, never in .dev.vars or .env, so the Worker never sees
// them: the Worker connects as stockroom_app through Hyperdrive.
//
// Every database has a dev and a production string, named in
// db/databases.ts. Stockroom Inventory has one, in its own Neon project:
//   OWNER_URL_DEV      step-21-dev      (the default)
//   OWNER_URL_PROD     step-21          (only with --prod, so production is
//                                        never the branch you hit by accident)
//
// Use Neon's DIRECT string (no -pooler in the host): migrations run in
// transactions and need a session of their own.
import { DATABASES, type DatabaseBinding, isDatabaseBinding, SHARED_DATABASE } from "../db/databases.ts";

export type OwnerTarget = { database: DatabaseBinding; connectionString: string; label: string };

// Which environment's branches a script works on.
export type Target = "dev" | "prod";

const BRANCH_LABEL: Record<Target, string> = {
  dev: "step-21-dev",
  prod: "step-21 (production)",
};

// Production only with --prod. Staging comes with instruction 7; until then
// --staging stops here, so it can never fall through to the dev branches.
export function targetOf(args: string[]): Target {
  if (args.includes("--staging")) {
    console.error("There is no staging environment yet. Use --prod, or nothing for dev.");
    process.exit(1);
  }
  return args.includes("--prod") ? "prod" : "dev";
}

// The OWNER string for one database, or a clear exit if it isn't set.
export function ownerUrlFor(database: DatabaseBinding, target: Target): OwnerTarget {
  const name = DATABASES[database].ownerEnv[target];
  const connectionString = process.env[name];
  if (!connectionString) {
    console.error(`${name} is not set. Copy the ".env.migrate" part of .env.example to .env.migrate and fill it in.`);
    process.exit(1);
  }
  return { database, connectionString, label: `${database} ${BRANCH_LABEL[target]}` };
}

// The shared database: db:migrate's default and the home of the tenants table.
export function ownerUrl(args: string[]): OwnerTarget {
  return ownerUrlFor(SHARED_DATABASE, targetOf(args));
}

// `--db <BINDING>` picks one database; without it, the shared one.
export function databaseArg(args: string[]): DatabaseBinding {
  const index = args.indexOf("--db");
  if (index === -1) return SHARED_DATABASE;
  const name = args[index + 1];
  if (!isDatabaseBinding(name)) {
    console.error(`--db must be one of: ${Object.keys(DATABASES).join(", ")}.`);
    process.exit(1);
  }
  return name;
}

// Where to show a connection string: host and database, never the password.
export function describe(target: OwnerTarget): string {
  const url = new URL(target.connectionString);
  return `${target.label}: ${url.hostname}${url.pathname} as ${url.username}`;
}
