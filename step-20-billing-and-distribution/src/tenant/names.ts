import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantOf } from "./context";

// Tenant-scoped names for everything the server stores or sends (book 18.12).
// Each one starts with the company from the verified tenant context, never
// from tool input, so two companies can never share an entry, an object or a
// message. Later steps use these for KV (settings, caches), Durable Objects,
// queue messages, Workflow runs, tasks and events.

// Workers KV refuses keys longer than 512 bytes.
const MAX_KV_KEY_BYTES = 512;

// A KV key for this company: org:<orgId>:<part>:<part>...
//   tenantKey(ctx, "settings")            org:abc:settings
//   tenantKey(ctx, "cache", "summary")    org:abc:cache:summary
// A part may not be empty or contain ":", so a part can never pretend to be
// another level of the key (a part of "x:org:other" would read like a second
// company's prefix to anyone scanning keys).
export function tenantKey(ctx: ServerContext, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  for (const part of parts) {
    if (part === "" || part.includes(":")) {
      throw new Error(`tenantKey parts must be non-empty and contain no ":" (got ${JSON.stringify(part)}).`);
    }
  }
  const key = ["org", tenantOf(ctx).orgId, ...parts].join(":");
  if (new TextEncoder().encode(key).length > MAX_KV_KEY_BYTES) {
    throw new Error(`tenantKey made a key longer than ${MAX_KV_KEY_BYTES} bytes, which KV refuses.`);
  }
  return key;
}

// A Durable Object name, for idFromName().
//   tenantObjectName(ctx)             org:<orgId>:user:<userId>  (this user's own state)
//   tenantObjectName(ctx, "company")  org:<orgId>                (state shared by the company)
// Both come from the verified context only, so a tool can't name another
// user's or company's object.
export function tenantObjectName(ctx: ServerContext, scope: "user" | "company" = "user"): string {
  const { orgId, userId } = tenantOf(ctx);
  return scope === "company" ? companyObjectName(orgId) : userObjectName(orgId, userId);
}

// The company's own object name, for code that has no request: the Stripe
// webhook (step 20), only for a company it has just found from its own record
// of a Checkout session.
export function companyObjectName(orgId: string): string {
  if (orgId === "" || orgId.includes(":")) throw new Error("companyObjectName needs a company id without ':'.");
  return `org:${orgId}`;
}

// The same user name, for background work that has no request (the events
// consumer, step 15). Only for a company and user it has just checked: the
// company from a verified envelope, the user from that company's own rows
// (row-level security on), and their membership read again from D1.
export function userObjectName(orgId: string, userId: string): string {
  if (orgId === "" || userId === "" || orgId.includes(":") || userId.includes(":")) {
    throw new Error("userObjectName needs a company and a user id without ':'.");
  }
  return `org:${orgId}:user:${userId}`;
}

// What every queue message, Workflow run, task and event carries, so the
// code that handles it later knows whose work it is. The handler must parse
// it with tenantEnvelopeSchema and re-check the user's current membership and
// role before it touches data: the work may run long after the request, and
// the user may have been removed or demoted since.
export const tenantEnvelopeSchema = z.strictObject({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  requestId: z.string().min(1),
});
export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

// The envelope for work started by this request. No role or tier: those are
// read again when the work runs, never trusted from the moment it began.
export function tenantEnvelope(ctx: ServerContext): TenantEnvelope {
  const { orgId, userId, requestId } = tenantOf(ctx);
  return { orgId, userId, requestId };
}

// A Workflow instance id (step 13), for a run this request starts or looks up:
//   tenantWorkflowId(ctx, runId)   org_<orgId>_run_<runId>
// Instance ids allow only letters, digits, "-" and "_" and at most 100
// characters, so ":" can't separate the parts here as it does in KV keys.
// The company still comes first, from the verified context, so a run id
// taken from tool input can only ever name a run of the caller's company.
const WORKFLOW_ID = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/;

export function workflowInstanceId(orgId: string, runId: string): string {
  const id = `org_${orgId}_run_${runId}`;
  if (!WORKFLOW_ID.test(id)) {
    throw new Error(`Can't make a Workflow instance id for company ${JSON.stringify(orgId)} and run ${JSON.stringify(runId)}.`);
  }
  return id;
}

export function tenantWorkflowId(ctx: ServerContext, runId: string): string {
  return workflowInstanceId(tenantOf(ctx).orgId, runId);
}
