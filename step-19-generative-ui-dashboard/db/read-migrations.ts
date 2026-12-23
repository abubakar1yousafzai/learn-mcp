import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MigrationFile } from "./migrate.ts";

// Reads db/migrations/*.sql from disk. Node only (the CLI and the test
// setup); the Worker never reads migration files.
export async function readMigrationFiles(): Promise<MigrationFile[]> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
  const names = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(dir, name), "utf8") })));
}
