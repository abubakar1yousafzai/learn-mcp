// Used only by Better Auth's CLI (npx auth generate), which runs in Node and
// can't load the Worker's src/auth/auth.ts (it imports cloudflare:workers).
// It builds the same instance with the same plugins, so the generated schema
// matches what the Worker uses.
//
// The database is an empty in-memory SQLite database from Node's built-in
// node:sqlite. D1 is SQLite, so the CLI compares the plugins' tables against
// this empty database and writes every CREATE TABLE we need. Nothing is
// stored. The URL and secret are placeholders the CLI never uses.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/create-auth";

export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  secret: "cli-only-placeholder-secret-not-used-at-runtime",
  ssoIdpOrigins: [],
});
