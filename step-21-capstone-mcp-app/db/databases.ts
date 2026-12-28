// Every database this server keeps company data in, by the name of its
// Hyperdrive binding in cloudflare.config.ts. The one list, read by the Worker's
// tenant router (src/db/router.ts) and by the scripts that migrate (scripts/),
// so they can never disagree about which databases exist.
//
//   HYPERDRIVE   the shared database: every company, kept apart by row-level
//                security. It also holds the tenants table.
//
// Stockroom Inventory has no enterprise tier (NOTES.md, "Extras left out"), so
// this is the only database. Adding a dedicated one later is a code change on
// purpose: add it here with tier "enterprise" and in cloudflare.config.ts,
// then deploy. A tenants row may only name a binding from this list.
//
// ownerEnv: the .env.migrate variables that hold this database's OWNER
// connection string for the dev, staging and production branches (scripts only; the
// Worker never sees them).
//
// No imports, so Node can run the scripts that read it without a build step.

export const DATABASES = {
  HYPERDRIVE: {
    tier: "shared",
    ownerEnv: { dev: "OWNER_URL_DEV", staging: "OWNER_URL_STAGING", prod: "OWNER_URL_PROD" },
  },
} as const satisfies Record<string, { tier: "shared" | "enterprise"; ownerEnv: { dev: string; staging: string; prod: string } }>;

export type DatabaseBinding = keyof typeof DATABASES;

// The shared database: where every company lives, and where the tenants
// table is.
export const SHARED_DATABASE: DatabaseBinding = "HYPERDRIVE";

export function isDatabaseBinding(name: unknown): name is DatabaseBinding {
  return typeof name === "string" && Object.hasOwn(DATABASES, name);
}
