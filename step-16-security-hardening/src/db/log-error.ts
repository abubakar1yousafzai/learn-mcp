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
  if (error instanceof Error) return { kind: error.name, message: redactSecrets(error.message) };
  return { kind: typeof error };
}

// Step 16: a library's message can quote what it was given: a connection
// string with its password, a URL with a token in it, a bearer token, a
// webhook secret. Those are cut out before the message reaches the logs.
export function redactSecrets(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@") // user:password@ in a URL
    .replace(/([?&](?:token|key|secret|password|sig|signature|code)=)[^&\s]+/gi, "$1[redacted]") // secrets in a query
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [redacted]") // Authorization values
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted jwt]") // JWTs
    .replace(/\bwhsec_[A-Za-z0-9+/=]+/g, "whsec_[redacted]") // webhook secrets
    .slice(0, 500);
}

// pg's DatabaseError: a five-character SQLSTATE code, like 23505.
type PostgresError = Error & { code: string } & Partial<Record<"severity" | "table" | "column" | "constraint" | "routine", unknown>>;

function isPostgresError(error: unknown): error is PostgresError {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code);
}
