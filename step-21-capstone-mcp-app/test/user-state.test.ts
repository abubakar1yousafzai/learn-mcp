import type { ServerContext } from "@modelcontextprotocol/server";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Tenant } from "../src/tenant/context";
import { userStateFor } from "../src/state/user-state-client";

// The UserState Durable Object, reached the way a tool reaches it: through
// userStateFor(ctx), with a handler context built by hand (as in
// tenant-names.test.ts). The question these tests answer: can one company's
// user ever land in another company's object?

function ctxFor(tenant: Partial<Tenant>): ServerContext {
  const full: Tenant = { orgId: "orgA", userId: "user-1", role: "staff", tier: "shared", database: "HYPERDRIVE", requestId: "req-1", ...tenant };
  return { http: { authInfo: { extra: { tenant: full } } } } as unknown as ServerContext;
}

describe("UserState naming", () => {
  // The same user ID can exist in two companies (an ID is only unique where
  // it was issued, and a person can belong to two companies). The company is
  // part of the object's name, so they must get two separate objects.
  it("gives the same user ID in two companies two different objects that never share state", async () => {
    const a = userStateFor(ctxFor({ orgId: "same-id-org-a", userId: "same-user" }));
    const b = userStateFor(ctxFor({ orgId: "same-id-org-b", userId: "same-user" }));

    expect(a.stub.id.equals(b.stub.id)).toBe(false);

    // Write something into A's storage, then look inside B: nothing there.
    await runInDurableObject(a.stub, (_instance, state) => {
      state.storage.kv.put("probe", "written by company A");
    });
    const seenInB = await runInDurableObject(b.stub, (_instance, state) => state.storage.kv.get("probe"));
    expect(seenInB).toBeUndefined();

    // Each object records its own owner.
    expect(await a.stub.owner(a.owner)).toEqual({ orgId: "same-id-org-a", userId: "same-user" });
    expect(await b.stub.owner(b.owner)).toEqual({ orgId: "same-id-org-b", userId: "same-user" });
  });

  it("brings the same user in the same company back to the same object", () => {
    const first = userStateFor(ctxFor({ orgId: "orgA", userId: "user-1", requestId: "req-1" }));
    const later = userStateFor(ctxFor({ orgId: "orgA", userId: "user-1", requestId: "req-2", role: "manager" }));
    // Request id and role don't change who you are, so the state follows the
    // user across requests, chats and clients.
    expect(first.stub.id.equals(later.stub.id)).toBe(true);
  });

  // Defence in depth: if a name were ever built wrong, the object would
  // still refuse a caller who isn't its owner.
  it("refuses a caller who is not the object's owner", async () => {
    const own = userStateFor(ctxFor({ orgId: "owner-org", userId: "owner-user" }));
    await own.stub.owner(own.owner);

    expect(await refusal(() => own.stub.owner({ orgId: "other-org", userId: "owner-user" }))).toMatch(/belongs to someone else/);
    expect(await refusal(() => own.stub.owner({ orgId: "owner-org", userId: "other-user" }))).toMatch(/belongs to someone else/);
  });

  // An RPC call's promise is a special object: handed to expect().rejects it
  // is also reported as an unhandled rejection. Awaiting it in try/catch
  // handles it once, plainly.
  async function refusal(call: () => Promise<unknown>): Promise<string> {
    try {
      await call();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return "no error";
  }

  it("has no way to open an object by a name the caller chooses", () => {
    // userStateFor takes only the context; there is no name parameter for a
    // tool to pass input into.
    expect(userStateFor.length).toBe(1);
    expect(env.USER_STATE).toBeDefined();
  });
});
