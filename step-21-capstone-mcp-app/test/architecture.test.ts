/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

// One rule of this server's shape, checked on the source itself: only
// src/db/ may import the connection (src/db/client.ts). Every tool reaches
// Neon through forTenant (src/db/tenant.ts), so no tool can run a query
// outside a transaction with the company set. The data matrix catches such a
// query by its effect (it sees no rows); this catches it by its import,
// before anything runs.
//
// Stockroom Inventory has no queues, events, sales reports or billing, so
// the rules for those bindings went with them. The purchase-order Workflow
// gets its own rule when it is added (instruction 6).

// The source files as text, bundled in at build time (Vite's import.meta.glob).
const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

// A value import of the connection or the driver. `import type` is fine: a
// type can't open a connection.
const CONNECTION_IMPORT = /^import\s+(?!type\s)[^;]*from\s+["'](?:pg|[^"']*db\/client)["']/m;

describe("architecture", () => {
  it("found the source files", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(10);
  });

  // The UserState binding is reached only through userStateFor
  // (src/state/user-state-client.ts), which names the object from the
  // verified tenant. Anywhere else could name an object from tool input.
  it("only src/state/ touches the USER_STATE binding", () => {
    const offenders = Object.entries(sources)
      .filter(([path]) => !path.startsWith("../src/state/"))
      .filter(([, text]) => /USER_STATE/.test(text.replace(/^\s*\/\/.*$/gm, "")))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("only src/db/ imports the database connection", () => {
    const offenders = Object.entries(sources)
      .filter(([path]) => !path.startsWith("../src/db/"))
      .filter(([, text]) => CONNECTION_IMPORT.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  // The tenant context is built in one place (src/tenant/context.ts) and read
  // only through tenantOf. A tool that read authInfo or the token itself
  // could take the company from somewhere else. src/auth/ is the sign-in
  // server, which puts org_id into the token in the first place.
  it("only src/tenant/, src/auth/ and src/index.ts touch authInfo or the token claims", () => {
    const allowed = (path: string) =>
      path.startsWith("../src/tenant/") || path.startsWith("../src/auth/") || path === "../src/index.ts";
    const offenders = Object.entries(sources)
      .filter(([path]) => !allowed(path))
      .filter(([, text]) => /authInfo|org_id\s*:|claims\./.test(text.replace(/^\s*\/\/.*$/gm, "")))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  // Tools never know which tier or database they use: only the database
  // layer (forTenant and the tenant router in src/db/) may ask.
  it("tools and business logic never read the tier, the database or a Hyperdrive binding", () => {
    const offenders = Object.entries(sources)
      .filter(([path]) => path.startsWith("../src/tools/") || path.startsWith("../src/settings/"))
      .filter(([, text]) => /\btier\b|\.database\b|HYPERDRIVE|db\/router|db\/databases/.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("every tool that touches Neon goes through forTenant", () => {
    const tools = Object.entries(sources).filter(([path]) => path.startsWith("../src/tools/"));
    for (const [path, text] of tools) {
      // registerAppTool (MCP Apps) registers a tool too.
      if (/register(App)?Tool\(/.test(text) && /db\.query\(|\(db\)/.test(text)) {
        expect(text, path).toMatch(/from\s+["']\.\.\/db\/tenant["']/);
      }
    }
  });

  // No token passthrough (MCP security best practices; SECURITY.md, R10): a
  // user's bearer token is read once, in src/index.ts, and handed to the SDK
  // as authInfo. Nothing else may read the Authorization header or the
  // token, so no outgoing call (Neon, Workers AI, CIMD) can carry
  // it. Those calls use the server's own credentials.
  it("only src/index.ts reads the bearer token, and nothing forwards it", () => {
    const offenders = Object.entries(sources)
      .filter(([path]) => path !== "../src/index.ts")
      .filter(([, text]) => /headers\.get\(\s*["']authorization["']|\bauthorization\s*:|authInfo\??\.token\b|\bBearer\s/i.test(text.replace(/^\s*\/\/.*$/gm, "")))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  // Every tool declares the scope its token needs (src/auth/scopes.ts), with
  // the SDK's requireScopes, so a new tool can't ship without one.
  it("every tool declares its scope with requireScopes", () => {
    const tools = Object.entries(sources).filter(([path, text]) => path.startsWith("../src/tools/") && /register(App)?Tool\(/.test(text));
    // 21 tools in 19 files: decide-purchase-order.ts registers approve,
    // reject and cancel.
    expect(tools.length).toBe(19);
    for (const [path, text] of tools) {
      expect(text, path).toMatch(/scopeChallenge: requireScopes\(SCOPES\.(read|write|admin)\)/);
    }
  });
});
