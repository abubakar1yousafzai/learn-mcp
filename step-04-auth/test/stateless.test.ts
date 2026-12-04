import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handler } from "../src/handler";
import { MCP_URL, signUpAndGetToken, type TestUser } from "./auth-helpers";

// Every /mcp call now needs an access token. One signed-in user, created
// through the real OAuth flow, makes the calls in this file.
let user: TestUser;
beforeAll(async () => {
  user = await signUpAndGetToken();
});

const PROTOCOL_VERSION = "2026-07-28";

// Sends one tools/call through the Worker's real fetch handler, exactly as a
// client would over Streamable HTTP. Since 2026-07-28 there is no initialize
// handshake: the version and client details travel with every request.
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// Asks for the tool list, the same way a client does before the model picks a tool.
async function listTools(): Promise<Response> {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      // A real client always sends Host; the MCP handler checks it on localhost.
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
  });
}

async function callTool(id: number, name: string, args: Record<string, unknown>): Promise<Response> {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      // A real client always sends Host; the MCP handler checks it on localhost.
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

// The response may come back as plain JSON or as a one-event SSE stream,
// so read either and return the JSON-RPC message.
async function readMessage(response: Response): Promise<any> { // any: raw JSON-RPC from the wire
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

async function call(id: number, name: string, args: Record<string, unknown>): Promise<any> { // any: see readMessage
  const message = await readMessage(await callTool(id, name, args));
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  return message.result;
}

// Sends any other JSON-RPC request (resources/list, resources/read, ...).
// Since 2026-07-28 a request that names one thing (a tool, a resource URI)
// repeats that name in the Mcp-Name header, so pass it for resources/read.
async function rpc(method: string, params: Record<string, unknown> = {}, name?: string): Promise<any> { // any: see readMessage
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      // A real client always sends Host; the MCP handler checks it on localhost.
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name === undefined ? {} : { "mcp-name": name }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  return readMessage(response);
}

describe("tool contract", () => {
  it("advertises a title, an output schema and the right annotations for every tool", async () => {
    const message = await readMessage(await listTools());
    const tools = Object.fromEntries(message.result.tools.map((t: any) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    for (const tool of Object.values<any>(tools)) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeTruthy();
    }
    // Read tools: safe to run without asking.
    expect(tools.list_notes.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.get_note.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.list_company_members.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    // Writes: create adds data, delete removes it for good.
    expect(tools.create_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.delete_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("returns structured content and a short text summary from every tool", async () => {
    const created = await call(1, "create_note", { title: "Summary check", body: "Short text please." });
    const id = created.structuredContent.id;
    const results = [
      created,
      await call(2, "list_notes", { limit: 5 }),
      await call(3, "get_note", { id }),
      await call(4, "delete_note", { id }),
    ];
    for (const result of results) {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toBeTypeOf("object");
      expect(result.content[0].type).toBe("text");
      expect(result.content[0].text.length).toBeGreaterThan(0);
    }
  });
});

describe("notes in Workers KV", () => {
  it("keeps 20 notes created concurrently, each readable by its own ID", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 at once, so requests overlap inside the same Worker. Each
    // request gets a fresh server, so the notes can only survive via KV.
    const created = await Promise.all(
      titles.map((title, i) => call(i + 1, "create_note", { title, body: `Call ${title} back.`, category: "call" })),
    );
    const ids: string[] = created.map((r) => r.structuredContent.id);
    expect(new Set(ids).size).toBe(20);

    const fetched = await Promise.all(ids.map((id, i) => call(100 + i, "get_note", { id })));
    fetched.forEach((result, i) => {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent.title).toBe(titles[i]);
    });
  });

  it("lists newest first, filters by category and pages with a cursor", async () => {
    const first = await call(1, "create_note", { title: "Older meeting", body: "Met the buyer.", category: "meeting" });
    // IDs sort by millisecond, so make sure the second note is created later.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await call(2, "create_note", { title: "Newer order", body: "Ordered 40 cartons.", category: "order" });

    const all = await call(3, "list_notes", { limit: 2 });
    expect(all.structuredContent.notes.map((n: any) => n.id)).toEqual([second.structuredContent.id, first.structuredContent.id]);

    const meetings = await call(4, "list_notes", { category: "meeting" });
    expect(meetings.structuredContent.notes.every((n: any) => n.category === "meeting")).toBe(true);

    const page1 = await call(5, "list_notes", { limit: 1 });
    expect(page1.structuredContent.nextCursor).toBeTypeOf("string");
    const page2 = await call(6, "list_notes", { limit: 1, cursor: page1.structuredContent.nextCursor });
    expect(page2.structuredContent.notes[0].id).not.toBe(page1.structuredContent.notes[0].id);
  });

  it("deletes a note, then reports a recoverable error for that ID", async () => {
    const note = await call(1, "create_note", { title: "Temp", body: "Delete me." });
    expect(note.structuredContent.category).toBe("general");
    const id = note.structuredContent.id;

    const deleted = await call(2, "delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    const again = await call(3, "get_note", { id });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("list_notes");
  });

});

describe("notes as resources", () => {
  it("offers the note://{id} template", async () => {
    const message = await rpc("resources/templates/list");
    const template = message.result.resourceTemplates.find((t: any) => t.uriTemplate === "note://{id}");
    expect(template).toMatchObject({ name: "note", mimeType: "text/markdown" });
    expect(template.description).toBeTruthy();
  });

  it("lists a new note as a resource, newest first", async () => {
    const created = await call(1, "create_note", { title: "Resource list check", body: "Listed?", category: "order" });
    const message = await rpc("resources/list");
    const first = message.result.resources[0];
    expect(first).toMatchObject({
      uri: `note://${created.structuredContent.id}`,
      name: "Resource list check",
      mimeType: "text/markdown",
    });
    expect(first.description).toContain("order");
  });

  it("returns the note's text from resources/read, cached privately", async () => {
    const created = await call(1, "create_note", { title: "Read me", body: "Wants 12 cartons by Monday.", category: "call" });
    const uri = `note://${created.structuredContent.id}`;
    const message = await rpc("resources/read", { uri }, uri);
    expect(message.error).toBeUndefined();
    const [content] = message.result.contents;
    expect(content).toMatchObject({ uri, mimeType: "text/markdown" });
    expect(content.text).toContain("# Read me");
    expect(content.text).toContain("Category: call");
    expect(content.text).toContain("Wants 12 cartons by Monday.");
    expect(message.result.cacheScope).toBe("private");
  });

  it.each([
    ["a missing note", "note://note_1234567890123abcdef12"],
    ["a malformed ID", "note://42"],
  ])("answers %s with -32602 Resource not found", async (_label, uri) => {
    const message = await rpc("resources/read", { uri }, uri);
    expect(message.result).toBeUndefined();
    expect(message.error.code).toBe(-32602);
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const message = await rpc("prompts/list");
    const prompt = message.result.prompts.find((p: any) => p.name === "summarize_notes");
    expect(prompt.title).toBeTruthy();
    expect(prompt.description).toBeTruthy();
    expect(prompt.arguments).toHaveLength(1);
    expect(prompt.arguments[0]).toMatchObject({ name: "tag" });
    expect(prompt.arguments[0].required).not.toBe(true);
  });

  it("without a tag, asks for all notes from the last 7 days through the notes tools and resources", async () => {
    const message = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    expect(message.error).toBeUndefined();
    const [first] = message.result.messages;
    expect(first.role).toBe("user");
    const text: string = first.content.text;
    expect(text).toContain("Call list_notes.");
    expect(text).toContain("note://");
    expect(text).toContain("get_note");
    expect(text).toContain("Do not create, change or delete");
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    expect(text).toContain(since);
  });

  it("with a tag, filters list_notes by that category", async () => {
    const message = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "order" } }, "summarize_notes");
    expect(message.result.messages[0].content.text).toContain('Call list_notes with category "order"');
  });

  it("refuses a tag that is not a note category with -32602", async () => {
    const message = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "gossip" } }, "summarize_notes");
    expect(message.result).toBeUndefined();
    expect(message.error.code).toBe(-32602);
  });
});

// The test runner cannot read a subscriptions/listen stream while another
// request writes to it (each fetch here is its own request context), so this
// checks that the tools call the handler's notify. The stream itself is
// checked by hand with curl against npm run dev (see NOTES.md).
describe("list-changed notification", () => {
  afterEach(() => vi.restoreAllMocks());

  it("publishes resources list_changed when a note is created or deleted", async () => {
    const notify = vi.spyOn(handler.notify, "resourcesChanged");

    const created = await call(1, "create_note", { title: "Ping", body: "Notify me." });
    expect(notify).toHaveBeenCalledTimes(1);

    await call(2, "delete_note", { id: created.structuredContent.id });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  // Without subscribe: true the server silently drops resourceSubscriptions,
  // so no client would ever receive resources/updated.
  it("declares resource subscriptions and list changes", async () => {
    const message = await rpc("server/discover");
    expect(message.error, JSON.stringify(message.error)).toBeUndefined();
    expect(message.result.capabilities.resources).toMatchObject({ subscribe: true, listChanged: true });
  });

  it("publishes resources/updated for the deleted note's URI only", async () => {
    const updated = vi.spyOn(handler.notify, "resourceUpdated");

    const created = await call(1, "create_note", { title: "Attached", body: "Watch me." });
    expect(updated).not.toHaveBeenCalled();

    const id = created.structuredContent.id;
    await call(2, "delete_note", { id });
    expect(updated).toHaveBeenCalledTimes(1);
    expect(updated).toHaveBeenCalledWith(`note://${id}`);
  });

  it("stays quiet when nothing changed", async () => {
    const changed = vi.spyOn(handler.notify, "resourcesChanged");
    const updated = vi.spyOn(handler.notify, "resourceUpdated");
    await call(1, "delete_note", { id: "note_1234567890123abcdef12" });
    await call(2, "create_note", { body: "missing title" });
    expect(changed).not.toHaveBeenCalled();
    expect(updated).not.toHaveBeenCalled();
  });
});

describe("errors the model can act on", () => {
  afterEach(() => vi.restoreAllMocks());

  // Each bad call must come back as a tool error (not a crash), naming the
  // field and saying how to fix it.
  it.each([
    ["get_note", { id: "42" }, ["id", "list_notes"]],
    ["get_note", {}, ["id is required", "list_notes"]],
    ["create_note", { body: "y" }, ["title is required"]],
    ["create_note", { title: "x", body: "y", category: "gossip" }, ["category", "follow_up"]],
    ["create_note", { title: "x".repeat(101), body: "y" }, ["100 characters"]],
    ["list_notes", { limit: 500 }, ["at most 50", "nextCursor"]],
    ["list_notes", { cursor: "" }, ["Leave it out"]],
  ])("%s %j explains the bad input", async (tool, args, hints) => {
    const result = await call(1, tool, args);
    expect(result.isError).toBe(true);
    for (const hint of hints) expect(result.content[0].text).toContain(hint);
  });

  it("says a missing note may be gone and points to list_notes", async () => {
    const missing = "note_1234567890123abcdef12";
    for (const tool of ["get_note", "delete_note"]) {
      const result = await call(1, tool, { id: missing });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(missing);
      expect(result.content[0].text).toContain("list_notes");
    }
  });

  it("turns a KV outage into a recoverable error without internals", async () => {
    vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("KV GET failed: 503 secret internals"));
    const result = await call(1, "get_note", { id: "note_1234567890123abcdef12" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("could not be reached");
    expect(result.content[0].text).not.toContain("secret internals");
  });

  it("tells the model to check before retrying a failed create", async () => {
    vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("KV PUT failed"));
    const result = await call(1, "create_note", { title: "x", body: "y" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Call list_notes first");
  });

  it("suggests starting over when a cursor is rejected", async () => {
    vi.spyOn(env.NOTES, "list").mockRejectedValue(new Error("KV LIST failed: 400 invalid cursor"));
    const result = await call(1, "list_notes", { cursor: "stale-cursor" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("without cursor");
  });
});
