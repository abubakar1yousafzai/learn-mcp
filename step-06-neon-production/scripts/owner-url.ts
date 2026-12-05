// Picks the OWNER connection string for db:migrate and db:seed.
//
// The owner role (neondb_owner) owns the tables, so only scripts run by you
// use it. It lives in .env.migrate (git-ignored), loaded by `node
// --env-file-if-exists`, never in .dev.vars or .env, so the Worker never sees
// it: the Worker connects as stockroom_app through Hyperdrive.
//
//   OWNER_URL_DEV   step-06-dev  (the default)
//   OWNER_URL_PROD  step-06      (only with --prod, so production is never
//                                 the branch you hit by accident)
//
// Use Neon's DIRECT string (no -pooler in the host): migrations run in
// transactions and need a session of their own.
export function ownerUrl(args: string[]): { connectionString: string; branch: string } {
  const prod = args.includes("--prod");
  const name = prod ? "OWNER_URL_PROD" : "OWNER_URL_DEV";
  const connectionString = process.env[name];
  if (!connectionString) {
    console.error(`${name} is not set. Copy the ".env.migrate" part of .env.example to .env.migrate and fill it in.`);
    process.exit(1);
  }
  return { connectionString, branch: prod ? "step-06 (production)" : "step-06-dev" };
}
