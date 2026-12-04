import { env } from "cloudflare:workers";
import { type Auth, createAuth } from "./create-auth";

let instance: Auth | undefined;

// The Worker's Better Auth instance, built on the first request and reused.
// Built lazily (not at module load) because Better Auth seeds its MCP
// resource row into D1 when it starts, and Workers forbid I/O outside a
// request. It holds configuration only; users, sessions and tokens live in
// D1, so nothing from one request is kept for the next.
export function getAuth(): Auth {
  instance ??= createAuth({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
  });
  return instance;
}
