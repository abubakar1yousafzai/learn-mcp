// OAuth scopes for /mcp: what a token may be used for.
//
// Three scopes, one per kind of tool, so a client (or a stolen token) holds
// only the powers it was granted:
//   stockroom:read   read-only tools and widgets
//   stockroom:write  staff work: stock movements, purchase-order drafts and
//                    orders, receiving deliveries
//   stockroom:admin  manager work: members, settings, products, suppliers,
//                    return rules, approving and cancelling purchase orders
//
// A scope only says what the TOKEN may be used for. Whether the PERSON may do
// it is still the role check: manager tools read the caller's role from the
// member table on every request (src/tenant/context.ts) and refuse staff
// with 403 even if their token carries stockroom:admin. Two independent
// guards (book lesson 18.4): the scope limits the client, the role limits
// the person.
//
// Kept free of imports, because Better Auth's CLI loads src/auth/create-auth.ts
// in Node to generate the schema.

export const SCOPES = {
  read: "stockroom:read",
  write: "stockroom:write",
  admin: "stockroom:admin",
} as const;

export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

// Who the user is, and a refresh token so they aren't asked to sign in
// every hour. Granted by the authorization server; never checked by /mcp.
export const IDENTITY_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

// Everything the authorization server offers, and what the 401 challenge
// asks a client to request at sign-in: all three /mcp scopes (Claude and
// ChatGPT may not step up to a new scope later, so asking for less would
// leave managers unable to use manager tools). Each tool
// still checks its own scope, so a client that asks for less gets less.
export const ALL_SCOPES: readonly string[] = [...IDENTITY_SCOPES, SCOPES.read, SCOPES.write, SCOPES.admin];

// The protocol methods that reach company data but aren't a tool call, and
// so aren't covered by a tool's requireScopes. src/index.ts checks these
// before the MCP handler runs. Methods not listed (tools/list, resources/list,
// server/discover, ping...) only describe the server and need no scope;
// tools/call is checked per tool, by the scopeChallenge on each tool.
export const METHOD_SCOPES: Readonly<Record<string, Scope>> = {
  "resources/read": SCOPES.read, // widget pages
};

// The scopes in a verified token's `scope` claim (space-separated).
export function scopesIn(claim: unknown): string[] {
  return typeof claim === "string" ? claim.split(" ").filter(Boolean) : [];
}
