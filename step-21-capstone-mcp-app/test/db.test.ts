import type { ClientBase } from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import { migrate, type MigrationFile } from "../db/migrate";
import { withDb } from "../src/db/client";
import { withOwnerDb } from "./owner-db";

// These run against the real Neon branch made for this run (see
// test/global-setup.ts), from inside the Workers runtime, with the same pg
// driver the server uses. No mocks: a wrong SQL statement fails here.
// withDb is the Worker's own path (HYPERDRIVE, as stockroom_app); withOwnerDb
// is the owner, for what the connector may not do.

describe("the Worker reaches Neon", () => {
  it("connects with pg and runs a query", async () => {
    const row = await withDb("HYPERDRIVE", async (db) => (await db.query("select current_database() as name, 1 + 1 as two")).rows[0]);
    // The database this run made: "neondb" on a Neon branch, a test_shared_*
    // database on CI's Postgres container (test/global-setup.ts).
    const expected = new URL(inject("testConnectorUrl")).pathname.slice(1);
    expect(row).toEqual({ name: expected, two: 2 });
  });

  it("connects as the connector role, never the owner", async () => {
    const row = await withDb("HYPERDRIVE", async (db) => (await db.query("select current_user as role")).rows[0]);
    expect(row).toEqual({ role: "stockroom_app" });
  });

  it("gives every client an error listener, so a dropped connection can't crash the request", async () => {
    const listeners = await withDb("HYPERDRIVE", async (db) => db.listenerCount("error"));
    expect(listeners).toBeGreaterThanOrEqual(1);
  });

  it("turns a killed connection into a normal rejected promise, and the next call still works", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // The server ends this very connection mid-query, like a Neon restart.
    await expect(withDb("HYPERDRIVE", (db) => db.query("select pg_terminate_backend(pg_backend_pid())"))).rejects.toThrow();
    expect(await withDb("HYPERDRIVE", async (db) => (await db.query("select 1 as ok")).rows[0])).toEqual({ ok: 1 });
    logged.mockRestore();
  });

  it("rejects bad SQL with Postgres's own message", async () => {
    await expect(withDb("HYPERDRIVE", (db) => db.query("select * from no_such_table"))).rejects.toThrow(/no_such_table/);
  });
});

describe("migrations on the run's fresh branch", () => {
  it("recorded every file in db/migrations, in order", async () => {
    // schema_migrations is the owner's: the connector can't read it.
    const names = await withOwnerDb(async (db) =>
      (await db.query<{ name: string }>("select name from schema_migrations order by name")).rows.map((r) => r.name),
    );
    expect(names).toEqual(inject("migrationNames"));
  });
});

// The runner's rules, checked in a scratch schema of their own, so they never
// disturb the real tables. search_path makes the runner's schema_migrations
// and the test files' tables land in that schema. Migrations run as the
// owner, so these do too.
async function inScratchSchema<T>(work: (db: ClientBase) => Promise<T>): Promise<T> {
  const schema = `migrate_test_${crypto.randomUUID().replaceAll("-", "")}`;
  return withOwnerDb(async (db) => {
    await db.query(`create schema ${schema}`);
    try {
      await db.query(`set search_path to ${schema}`);
      return await work(db);
    } finally {
      await db.query(`drop schema ${schema} cascade`);
    }
  });
}

const first: MigrationFile = { name: "0001_create_regions.sql", sql: "create table regions (region_id int primary key, name text not null);" };
const second: MigrationFile = { name: "0002_add_regions.sql", sql: "insert into regions values (1, 'North'), (2, 'South');" };

describe("the migration runner", () => {
  it("applies files in number order, once each, and records them", async () => {
    await inScratchSchema(async (db) => {
      // Given out of order on purpose: the runner sorts them.
      expect(await migrate(db, [second, first])).toEqual({ applied: [first.name, second.name], skipped: [] });
      expect(await migrate(db, [first, second])).toEqual({ applied: [], skipped: [first.name, second.name] });
      expect((await db.query("select count(*)::int as n from regions")).rows[0].n).toBe(2);
    });
  });

  it("refuses a file that was edited after it ran", async () => {
    await inScratchSchema(async (db) => {
      await migrate(db, [first]);
      const edited = { ...first, sql: first.sql.replace("not null", "") };
      await expect(migrate(db, [edited])).rejects.toThrow(/edited after it ran/);
    });
  });

  it("refuses a new file numbered before one that already ran", async () => {
    await inScratchSchema(async (db) => {
      await migrate(db, [{ ...second, name: "0002_create_other.sql", sql: "select 1;" }]);
      await expect(migrate(db, [first, { ...second, name: "0002_create_other.sql", sql: "select 1;" }])).rejects.toThrow(
        /numbered before/,
      );
    });
  });

  it("rolls back a failing file completely and does not record it", async () => {
    await inScratchSchema(async (db) => {
      const broken = { name: "0001_broken.sql", sql: "create table half_made (id int); select * from no_such_table;" };
      await expect(migrate(db, [broken])).rejects.toThrow(/0001_broken.sql failed and was rolled back/);
      expect((await db.query("select to_regclass('half_made') as t")).rows[0].t).toBeNull();
      expect((await db.query("select count(*)::int as n from schema_migrations")).rows[0].n).toBe(0);
    });
  });

  it("refuses badly named files and duplicate numbers", async () => {
    await inScratchSchema(async (db) => {
      await expect(migrate(db, [{ name: "create.sql", sql: "select 1;" }])).rejects.toThrow(/named like/);
      await expect(migrate(db, [first, { ...second, name: "0001_again.sql" }])).rejects.toThrow(/share the number/);
    });
  });
});
