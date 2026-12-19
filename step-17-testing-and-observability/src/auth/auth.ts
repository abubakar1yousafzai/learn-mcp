import { env } from "cloudflare:workers";
import { authSecret } from "../secrets";
import { type Auth, createAuth } from "./create-auth";

// Shorter than this is too easy to guess. 32 random bytes in base64 (what
// `npx auth secret` or `openssl rand -base64 32` prints) is 44 characters.
const MIN_SECRET_LENGTH = 32;

// Refuses to run with a missing or short secret. Without this guard, a deploy
// that forgot `cf workers secrets update BETTER_AUTH_SECRET` would not fail: Better
// Auth would fall back to its built-in default secret, a value printed in its
// public source code. It refuses that only when NODE_ENV is "production", and
// a Worker has no NODE_ENV unless you add one. Anyone who knows the default
// could then forge our signed cookies and OAuth state.
export function checkSecret(secret: string | undefined): string {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters. ` +
        "Set it with `npx cf workers secrets update BETTER_AUTH_SECRET` (and in .dev.vars for local dev).",
    );
  }
  return secret;
}

// SSO_IDP_ORIGINS is a comma-separated list in cloudflare.config.ts. Each entry
// must be a bare https origin; anything else is a config mistake, so we stop.
export function parseOrigins(list: string | undefined): string[] {
  return (list ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const url = new URL(entry);
      if (url.protocol !== "https:" || url.origin !== entry) {
        throw new Error(`SSO_IDP_ORIGINS entries must be https origins like https://acme.okta.com, not ${entry}`);
      }
      return url.origin;
    });
}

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
    secret: checkSecret(authSecret()),
    ssoIdpOrigins: parseOrigins(env.SSO_IDP_ORIGINS),
  });
  return instance;
}
