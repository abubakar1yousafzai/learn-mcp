import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { type Tenant, tenantOf } from "../tenant/context";
import { tenantObjectName, userObjectName } from "../tenant/names";
import type { StateOwner, UserState } from "./user-state";

// The only way a tool reaches a UserState object.
//
// The name is tenantObjectName(ctx): org:<orgId>:user:<userId>, built from
// the verified tenant context (the token's company and user, with membership
// re-checked in the database on this request). Never from tool input: a
// name is the key to the object, so a name taken from arguments would let a
// caller (or text injected into the chat) open any user's state in any
// company. And the company is in the name, so the same user ID in two
// companies gets two objects.
export function userStateFor(ctx: ServerContext): { stub: DurableObjectStub<UserState>; owner: StateOwner } {
  const { orgId, userId } = tenantOf(ctx);
  return {
    // cf's generated types can't see which class a bindings.durableObject()
    // serves, so USER_STATE comes out untyped; this names it. The class is
    // this Worker's own UserState export (cloudflare.config.ts).
    stub: (env.USER_STATE as DurableObjectNamespace<UserState>).getByName(tenantObjectName(ctx)),
    owner: { orgId, userId },
  };
}

// The same object where there is a Tenant but no tool context: src/index.ts
// counts /mcp requests that aren't tool calls against the user's limit. It
// takes a Tenant, the type resolveTenant returns after reading the user's
// membership from D1, so only a user who is a member right now is reached.
export function memberStateFor(member: Tenant): { stub: DurableObjectStub<UserState>; owner: StateOwner } {
  return {
    stub: (env.USER_STATE as DurableObjectNamespace<UserState>).getByName(userObjectName(member.orgId, member.userId)),
    owner: { orgId: member.orgId, userId: member.userId },
  };
}
