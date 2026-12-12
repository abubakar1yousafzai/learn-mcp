// What we write to the logs about a database error: enough to find the
// cause, never a row (book lesson 19.10).
//
// Postgres puts row values in some of its messages and in `detail`, for
// example: Key (org_id, order_no)=(Sree3K..., SO-10131) already exists, or
// invalid input syntax for type integer: "Blue Door". Logs are kept, shipped
// and read by people who may not see that company's data. So for a Postgres
// error we keep only its code and the names of what it was about; for any
// other error (a dropped connection, a timeout) the message, which carries
// no rows.
export function errorForLog(error: unknown): Record<string, string> {
  if (isPostgresError(error)) {
    const fields: Record<string, string> = { kind: "postgres", code: error.code };
    for (const key of ["severity", "table", "column", "constraint", "routine"] as const) {
      const value = error[key];
      if (typeof value === "string" && value !== "") fields[key] = value;
    }
    return fields;
  }
  if (error instanceof Error) return { kind: error.name, message: error.message };
  return { kind: typeof error };
}

// pg's DatabaseError: a five-character SQLSTATE code, like 23505.
type PostgresError = Error & { code: string } & Partial<Record<"severity" | "table" | "column" | "constraint" | "routine", unknown>>;

function isPostgresError(error: unknown): error is PostgresError {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code);
}
