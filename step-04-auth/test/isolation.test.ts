import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createNote, getNote, listNotes } from "../src/notes/store";
import { MCP_URL, setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "isolation-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// Sends one JSON-RPC request to /mcp as `user` and returns the message.
async function rpc(user: TestUser, method: string, params: Record<string, unknown>, name?: string): Promise<any> { // any: raw JSON-RPC from the wire
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name && { "mcp-name": name }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  const text = await response.text();
  const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(data);
}

async function callTool(user: TestUser, name: string, args: Record<string, unknown>): Promise<any> { // any: raw tool result
  return (await rpc(user, "tools/call", { name, arguments: args }, name)).result;
}

// Two people in two different companies, each signed in through OAuth.
let alice: TestUser;
let bob: TestUser;
let aliceNoteId: string;

beforeAll(async () => {
  alice = await signUpAndGetToken("Alice");
  bob = await signUpAndGetToken("Bob");
  const created = await callTool(alice, "create_note", { title: "Alice's secret", body: "Only Alice may read this." });
  aliceNoteId = created.structuredContent.id;
});

describe("each user sees only their own notes", () => {
  it("stores the note under the owner's company and user prefix in KV", async () => {
    const key = `org:${alice.orgId}:user:${alice.userId}:note:${aliceNoteId}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });

  it("does not let Bob read Alice's note, even with its exact ID", async () => {
    const result = await callTool(bob, "get_note", { id: aliceNoteId });
    expect(result.isError).toBe(true);
    // The same answer as a note that never existed: it doesn't confirm the ID is real.
    expect(result.content[0].text).toContain("You have no note with the ID");
    expect(result.content[0].text).not.toContain("Alice");
  });

  it("does not show Alice's note in Bob's list", async () => {
    const result = await callTool(bob, "list_notes", { limit: 50 });
    const ids = result.structuredContent.notes.map((note: { id: string }) => note.id);
    expect(ids).not.toContain(aliceNoteId);
  });

  it("does not let Bob delete Alice's note", async () => {
    const result = await callTool(bob, "delete_note", { id: aliceNoteId });
    expect(result.isError).toBe(true);
    // Still there for Alice.
    const stillThere = await callTool(alice, "get_note", { id: aliceNoteId });
    expect(stillThere.isError).not.toBe(true);
    expect(stillThere.structuredContent.title).toBe("Alice's secret");
  });

  it("does not let Bob read Alice's note as a resource, or see it in resources/list", async () => {
    // Control: the same request works for Alice, so the refusal below is
    // about Bob, not a broken request.
    const own = await rpc(alice, "resources/read", { uri: `note://${aliceNoteId}` }, `note://${aliceNoteId}`);
    expect(own.result?.contents?.[0]?.text).toContain("Alice's secret");
    const ownList = await rpc(alice, "resources/list", {});
    expect(ownList.result.resources.map((r: { uri: string }) => r.uri)).toContain(`note://${aliceNoteId}`);

    const read = await rpc(bob, "resources/read", { uri: `note://${aliceNoteId}` }, `note://${aliceNoteId}`);
    expect(read.error?.code).toBe(-32602); // Resource not found

    const list = await rpc(bob, "resources/list", {});
    const uris = list.result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).not.toContain(`note://${aliceNoteId}`);
  });

  it("keeps two users in the same company apart too", async () => {
    // The key includes the user, not just the company.
    const orgId = "org_shared_test";
    const owner = { orgId, userId: "user_one" };
    const colleague = { orgId, userId: "user_two" };
    const note = await createNote(owner, { title: "Mine", body: "Just mine.", category: "general" });

    expect(await getNote(colleague, note.id)).toBeNull();
    expect((await listNotes(colleague, { limit: 50 })).notes).toEqual([]);
    expect(await getNote(owner, note.id)).not.toBeNull();
  });
});

describe("list_company_members is for admins only", () => {
  it("lists the company for an admin", async () => {
    const admin = await signUpAndGetToken("Ada Admin");
    const result = await callTool(admin, "list_company_members", {});
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.members).toEqual([
      expect.objectContaining({ email: admin.email, role: "admin" }),
    ]);
  });

  it("returns a clear 403-style error to a member", async () => {
    const member = await signUpAndGetToken("Max Member");
    await setRole(member, "member");
    const result = await callTool(member, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins/);
    expect(result.structuredContent).toBeUndefined();
  });
});
