import { afterEach, describe, expect, it, vi } from "vitest";
import { errorForLog } from "../src/db/log-error";
import { storageError } from "../src/tools/errors";
import { withTenant } from "../src/db/tenant";

// Lesson 19.10: rows stay out of logs and errors. Postgres puts values in
// some messages and in `detail`; neither may reach a log line or a tool
// result.

// A Postgres error carrying another company's values, the way pg builds one.
function postgresError(): Error {
  const error = new Error('duplicate key value violates unique constraint "orders_org_id_order_no_key"') as Error & Record<string, unknown>;
  error.code = "23505";
  error.severity = "ERROR";
  error.detail = "Key (org_id, order_no)=(org_secret_company, SO-424242) already exists.";
  error.table = "orders";
  error.constraint = "orders_org_id_order_no_key";
  return error;
}

describe("errors in logs", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps a Postgres error's code and names, not its values", () => {
    const logged = JSON.stringify(errorForLog(postgresError()));
    expect(logged).toContain("23505");
    expect(logged).toContain("orders_org_id_order_no_key");
    expect(logged).not.toContain("org_secret_company");
    expect(logged).not.toContain("SO-424242");
  });

  it("storageError logs no values and tells the model none", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = storageError("update_company_settings", postgresError());
    const logged = log.mock.calls.flat().join(" ");
    for (const secret of ["org_secret_company", "SO-424242"]) {
      expect(logged).not.toContain(secret);
      expect(result.content[0].text).not.toContain(secret);
    }
  });

  it("a real Postgres error with a value in its message is logged without it", async () => {
    // Postgres echoes the bad text back: invalid input syntax for type integer: "Blue Door".
    const error = await withTenant("org_log_test", (db) => db.query("select 'Blue Door'::int")).catch((e: unknown) => e);
    expect(String(error)).toContain("Blue Door");
    expect(JSON.stringify(errorForLog(error))).not.toContain("Blue Door");
    expect(errorForLog(error)).toMatchObject({ kind: "postgres", code: "22P02" });
  });

  it("keeps the message of a non-database error, such as a dropped connection", () => {
    expect(errorForLog(new Error("connect ETIMEDOUT"))).toEqual({ kind: "Error", message: "connect ETIMEDOUT" });
  });
});
