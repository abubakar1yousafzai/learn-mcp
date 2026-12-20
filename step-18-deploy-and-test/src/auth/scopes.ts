// OAuth scopes for /mcp (step 16): what a token may be used for.
//
// Three scopes, one per kind of tool, so a client (or a stolen token) holds
// only the powers it was granted:
//   stockroom:read   read-only tools, widgets, skills, events/list and poll,
//                    tasks/get
//   stockroom:write  a member's own changes: orders, the draft, reports,
//                    events/subscribe and unsubscribe, tasks/cancel and update
//   stockroom:admin  company administration: members, settings, playbook,
//                    policies, bulk imports, report approval
//
// A scope only says what the TOKEN may be used for. Whether the PERSON may do
// it is still the role check: admin tools read the caller's role from the
// member table on every request (src/tenant/context.ts) and refuse a member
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
// asks a client to request at sign-in: all three /mcp scopes (the decision
// for this step: Claude and ChatGPT may not step up to a new scope later, so
// asking for less would leave admins unable to use admin tools). Each tool
// still checks its own scope, so a client that asks for less gets less.
export const ALL_SCOPES: readonly string[] = [...IDENTITY_SCOPES, SCOPES.read, SCOPES.write, SCOPES.admin];

// The protocol methods that reach company data but aren't a tool call, and
// so aren't covered by a tool's requireScopes. src/index.ts checks these
// before the MCP handler runs. Methods not listed (tools/list, resources/list,
// server/discover, ping...) only describe the server and need no scope;
// tools/call is checked per tool, by the scopeChallenge on each tool.
export const METHOD_SCOPES: Readonly<Record<string, Scope>> = {
  "resources/read": SCOPES.read, // widgets and skill files
  "skills/list": SCOPES.read,
  "skills/get": SCOPES.read,
  "events/list": SCOPES.read,
  "events/poll": SCOPES.read,
  "tasks/get": SCOPES.read,
  "events/subscribe": SCOPES.write, // starts sending company events to a URL
  "events/unsubscribe": SCOPES.write,
  "tasks/cancel": SCOPES.write,
  "tasks/update": SCOPES.write, // answers a task's confirmation form
};

// The scopes in a verified token's `scope` claim (space-separated).
export function scopesIn(claim: unknown): string[] {
  return typeof claim === "string" ? claim.split(" ").filter(Boolean) : [];
}
