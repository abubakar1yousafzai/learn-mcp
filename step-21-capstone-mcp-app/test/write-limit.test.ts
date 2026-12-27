/// <reference types="vite/client" />
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MCP_URL, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";

// The write rate limit in UserState: at most WRITE_LIMIT_PER_MINUTE write-tool
// calls per user per minute (20 in cloudflare.config.ts; the tests run with 1000 so
// the other suites can write freely). Making 1000 real calls here would be
// slow, so each test fills the user's window directly with write times, as
// earlier calls would have, then makes the real call through /mcp.

const LIMIT = Number(env.WRITE_LIMIT_PER_MINUTE);
const MINUTE = 60_000;

let user: TestUser;
let other: TestUser;

const stateOf = (u: TestUser) => env.USER_STATE.getByName(`org:${u.orgId}:user:${u.userId}`);
const setWrites = (u: TestUser, times: number[]) =>
  runInDurableObject(stateOf(u), (_instance, state) => state.storage.kv.put("writes", times));
const writes = (u: TestUser) => runInDurableObject(stateOf(u), (_instance, state) => state.storage.kv.get<number[]>("writes") ?? []);

// `count` writes, all made `ago` ms before now.
const fill = (count: number, ago: number) => Array.from({ length: count }, () => Date.now() - ago);

// Valid arguments for every write tool, so the call reaches the tool itself
// (the SDK checks the schema first). None of them gets far enough to write.
const WRITE_ARGS: Record<string, Record<string, unknown>> = {
  update_company_settings: { po_reminder_days: 5 },
  invite_member: { email: "limit-probe@example.com" },
  remove_member: { email: "limit-probe@example.com" },
  // This user's company has no inventory, so each is refused before writing:
  // no such product, supplier, order or numbered rule.
  record_stock_movement: { sku: "NONE-1", kind: "issue", quantity: 1, reason: "probe", idempotency_key: "probe-key-1" },
  create_purchase_order: { supplier_id: 2147483647, lines: [{ sku: "NONE-1", quantity: 1 }] },
  receive_purchase_order: { po_number: 1 },
  approve_purchase_order: { po_number: 1 },
  reject_purchase_order: { po_number: 1, reason: "probe" },
  cancel_purchase_order: { po_number: 1 },
  upsert_product: { sku: "NONE-1", name: "Probe", unit_cost_cents: 1, supplier_id: 2147483647 },
  upsert_supplier: { supplier_id: 2147483647, name: "Probe" },
  add_return_rules_document: { document_id: "probe", title: "Probe", text: "No numbered rules here." },
};

// A write that succeeds with no confirmation: inviting a new staff member.
// Each call gets its own address, so calls never meet the same invitation.
const invite = (u: TestUser) => callTool(u, "invite_member", { email: `limit-${crypto.randomUUID().slice(0, 8)}@example.com` });

beforeAll(async () => {
  user = await signUpAndGetToken("Rita Rate");
  other = await signUpAndGetToken("Omar Other");
  // One call each, so each object has its owner before the tests reach in.
  await callTool(user, "list_my_companies", {});
  await callTool(other, "list_my_companies", {});
});

beforeEach(async () => {
  await setWrites(user, []);
});

describe("write rate limit", () => {
  it("runs with the limit cloudflare.config.ts sets: 20 per user per minute", () => {
    const configs = import.meta.glob<string>("../cloudflare.config.ts", { query: "?raw", import: "default", eager: true });
    expect(Object.values(configs)[0]).toMatch(/WRITE_LIMIT_PER_MINUTE:\s*bindings\.text\("20"\)/);
  });

  it("counts each write call, and lets calls through below the limit", async () => {
    await setWrites(user, fill(LIMIT - 1, 1_000));
    const result = await invite(user);
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    expect(await writes(user)).toHaveLength(LIMIT);
  });

  it("refuses the next write with a clear, recoverable error that says when to try again", async () => {
    // The window is full, and its oldest write was 30 s ago: a place frees in about 30 s.
    await setWrites(user, fill(LIMIT, 30_000));
    const result = await callTool(user, "update_company_settings", { currency: "USD" });

    expect(result.isError).toBe(true);
    const text: string = result.content[0].text;
    expect(text).toMatch(/^429 Too Many Requests/);
    expect(text).toMatch(/Nothing was changed/);
    const seconds = Number(/Wait (\d+) seconds?/.exec(text)?.[1]);
    expect(seconds).toBeGreaterThanOrEqual(25);
    expect(seconds).toBeLessThanOrEqual(31);

    // Refused calls aren't counted, and nothing was saved.
    expect(await writes(user)).toHaveLength(LIMIT);
    expect((await callTool(user, "get_company_settings", {})).structuredContent.configured).toBe(false);
  });

  it("forgets writes older than a minute", async () => {
    await setWrites(user, fill(LIMIT, MINUTE + 1_000));
    const result = await invite(user);
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    expect(await writes(user)).toHaveLength(1);
  });

  it("checks the limit at the start of every write tool, and never counts a read", async () => {
    const message = await toolsList(user);
    const writeTools = message.result.tools.filter((t: any) => t.annotations?.readOnlyHint === false).map((t: any) => t.name).sort(); // any: tools/list from the wire
    expect(writeTools).toEqual(Object.keys(WRITE_ARGS).sort());

    await setWrites(user, fill(LIMIT, 1_000));
    for (const name of writeTools) {
      const result = await callTool(user, name, WRITE_ARGS[name]!);
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text, name).toMatch(/^429 Too Many Requests/);
    }

    // Reads still work with the window full, and add nothing to it.
    for (const name of ["list_company_members", "list_my_companies", "get_company_settings"]) {
      const result = await callTool(user, name, {});
      expect(result.isError, name).not.toBe(true);
    }
    expect(await writes(user)).toHaveLength(LIMIT);
  });

  // Truly simultaneous calls: all sent at once, none waiting for another, as
  // two chats or two clients firing together would. The window has exactly
  // 20 places left, so exactly 20 of 30 must pass and 10 must get a 429. The
  // object runs one call at a time and each check-and-count has no await
  // inside, so no two calls can both take the last place.
  it("lets exactly the free places through when 30 calls arrive at the same moment", async () => {
    const free = 20;
    await setWrites(user, fill(LIMIT - free, 1_000));

    const results = await Promise.all(Array.from({ length: 30 }, () => invite(user)));

    const passed = results.filter((r) => r.isError !== true);
    const refused = results.filter((r) => r.isError === true);
    expect(passed).toHaveLength(free);
    expect(refused).toHaveLength(10);
    for (const r of refused) expect(r.content[0].text).toMatch(/^429 Too Many Requests/);
    expect(await writes(user)).toHaveLength(LIMIT);
  });

  it("limits each user on their own: one user's full window doesn't slow another", async () => {
    await setWrites(user, fill(LIMIT, 1_000));
    await setWrites(other, []);
    const result = await invite(other);
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
  });
});

async function toolsList(u: TestUser): Promise<any> { // any: raw JSON-RPC from the wire
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${u.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "write-limit-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return JSON.parse(text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5));
}
