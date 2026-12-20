// Every database this server keeps company data in, by the name of its
// Hyperdrive binding in cloudflare.config.ts. The one list, read by the Worker's
// tenant router (src/db/router.ts) and by the scripts that migrate and seed
// (scripts/), so they can never disagree about which databases exist.
//
//   HYPERDRIVE               the shared database: every shared-tier company,
//                            kept apart by row-level security. It also holds
//                            the tenants table that says who is where.
//   HYPERDRIVE_ENTERPRISE_1  a dedicated database, in its own Neon project,
//                            for one enterprise company (TENANCY.md).
//
// Adding an enterprise company's database is a code change on purpose: add
// it here and in cloudflare.config.ts, then deploy. A tenants row may only name a
// binding from this list, so a bad row can't send a company anywhere else.
//
// ownerEnv: the .env.migrate variables that hold this database's OWNER
// connection string for the dev, staging (step 18) and production branches
// (scripts only; the Worker never sees them).
//
// No imports, so Node can run the scripts that read it without a build step.

export const DATABASES = {
  HYPERDRIVE: {
    tier: "shared",
    ownerEnv: { dev: "OWNER_URL_DEV", staging: "OWNER_URL_STAGING", prod: "OWNER_URL_PROD" },
  },
  HYPERDRIVE_ENTERPRISE_1: {
    tier: "enterprise",
    ownerEnv: {
      dev: "OWNER_URL_ENTERPRISE_1_DEV",
      staging: "OWNER_URL_ENTERPRISE_1_STAGING",
      prod: "OWNER_URL_ENTERPRISE_1_PROD",
    },
  },
} as const;

export type DatabaseBinding = keyof typeof DATABASES;

// The shared database: where every company starts, and where the tenants
// table lives.
export const SHARED_DATABASE: DatabaseBinding = "HYPERDRIVE";

export function isDatabaseBinding(name: unknown): name is DatabaseBinding {
  return typeof name === "string" && Object.hasOwn(DATABASES, name);
}
