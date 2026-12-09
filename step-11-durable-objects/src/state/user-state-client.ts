import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { tenantOf } from "../tenant/context";
import { tenantObjectName } from "../tenant/names";
import type { StateOwner, UserState } from "./user-state";

// The only way a tool reaches a UserState object.
//
// The name is tenantObjectName(ctx): org:<orgId>:user:<userId>, built from
// the verified tenant context (the token's company and user, with membership
// re-checked in the database on this request). Never from tool input: a
// name is the key to the object, so a name taken from arguments would let a
// caller (or text injected into the chat) open any user's draft in any
// company. And the company is in the name, so the same user ID in two
// companies gets two objects.
export function userStateFor(ctx: ServerContext): { stub: DurableObjectStub<UserState>; owner: StateOwner } {
  const { orgId, userId } = tenantOf(ctx);
  return {
    stub: env.USER_STATE.getByName(tenantObjectName(ctx)),
    owner: { orgId, userId },
  };
}
