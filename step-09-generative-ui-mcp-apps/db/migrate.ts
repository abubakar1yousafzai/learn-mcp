import type { ClientBase } from "pg";

// A tiny migration runner. Every schema change is a numbered SQL file in
// db/migrations/ (0001_..., 0002_...). This applies the ones a database has
// not run yet, in order, once each, and records them in schema_migrations.
//
// Why our own instead of a library: it is about 80 lines you can read in one
// sitting, it adds no dependency, and it hides no SQL (this step is about the
// SQL). The same function runs from `npm run db:migrate` (scripts/migrate.ts),
// from the test setup on a fresh branch, and later across every company's
// database. Wrangler's migration command only knows D1, not Postgres.
//
// It runs in Node and in the Workers runtime, so it uses only what both have
// (Web Crypto for the checksum, a pg client passed in).
//
// Row-level security (0006 onward): each file runs in its own transaction,
// with no company set. Schema changes don't need one. A file that reads or
// writes business rows sets the company itself, at its top, the way the
// Worker does: select set_config('app.tenant_id', '<org id>', true);
// That lasts until the file's COMMIT, so it can't leak into the next file.

export type MigrationFile = { name: string; sql: string };
export type MigrationResult = { applied: string[]; skipped: string[] };

// 0001_create_something.sql: four digits, then lowercase words.
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

// Any fixed number works: it names the advisory lock that stops two runs
// (two terminals, or two test files) from migrating the same database at once.
const LOCK_ID = 2026_0505;

export async function migrate(db: ClientBase, files: MigrationFile[]): Promise<MigrationResult> {
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  for (const [index, file] of sorted.entries()) {
    if (!FILE_NAME.test(file.name)) {
      throw new Error(`${file.name}: migration files are named like 0001_create_customers.sql.`);
    }
    if (index > 0 && sorted[index - 1]?.name.slice(0, 4) === file.name.slice(0, 4)) {
      throw new Error(`${file.name}: two migrations share the number ${file.name.slice(0, 4)}.`);
    }
  }

  // A session lock: held until we unlock it, across the transactions below.
  // (It needs a direct connection, not a pooled one that may switch sessions.)
  await db.query("select pg_advisory_lock($1)", [LOCK_ID]);
  try {
    // The runner's own record: one row per migration that has run.
    // name is the primary key, so the same file can never be recorded twice.
    await db.query(`
      create table if not exists schema_migrations (
        name       text primary key,
        checksum   text not null,
        applied_at timestamptz not null default now()
      )`);

    const { rows } = await db.query<{ name: string; checksum: string }>(
      "select name, checksum from schema_migrations order by name",
    );
    const recorded = new Map(rows.map((row) => [row.name, row.checksum]));
    const lastRecorded = rows.at(-1)?.name;

    for (const name of recorded.keys()) {
      if (!sorted.some((file) => file.name === name)) {
        throw new Error(`${name} ran on this database but its file is missing. Never delete a migration that has run.`);
      }
    }

    const result: MigrationResult = { applied: [], skipped: [] };
    for (const file of sorted) {
      const checksum = await sha256(file.sql);
      const previous = recorded.get(file.name);

      if (previous !== undefined) {
        // Already ran. Its file must not have changed since, or databases
        // migrated before and after the edit would quietly differ.
        if (previous !== checksum) {
          throw new Error(`${file.name} was edited after it ran. Put the change in a new migration instead.`);
        }
        result.skipped.push(file.name);
        continue;
      }

      // A new file numbered before one that already ran would apply out of
      // order here, and in order on a fresh database: refuse.
      if (lastRecorded !== undefined && file.name < lastRecorded) {
        throw new Error(`${file.name} is numbered before ${lastRecorded}, which already ran. Give it the next free number.`);
      }

      // The file and its record commit together, or not at all: a failed
      // migration leaves no half-made tables and is not marked as run.
      // (So a migration can't use statements Postgres forbids in a
      // transaction, such as CREATE INDEX CONCURRENTLY.)
      await db.query("begin");
      try {
        await db.query(file.sql);
        await db.query("insert into schema_migrations (name, checksum) values ($1, $2)", [file.name, checksum]);
        await db.query("commit");
      } catch (error) {
        await db.query("rollback");
        throw new Error(`${file.name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
      }
      result.applied.push(file.name);
    }
    return result;
  } finally {
    await db.query("select pg_advisory_unlock($1)", [LOCK_ID]);
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
