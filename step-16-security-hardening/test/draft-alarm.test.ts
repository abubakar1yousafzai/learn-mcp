import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import type { Draft } from "../src/schemas/draft";
import { DRAFT_TTL_MS, WRITE_WINDOW_MS } from "../src/state/user-state";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// The UserState alarm: a draft left untouched for 24 hours is cleared, and an
// object with nothing left deletes its storage. Nobody waits a day here: each
// test dates the stored draft back, then runs the alarm now with
// runDurableObjectAlarm, the way Cloudflare would when its time came.

let user: TestUser;
let productId: number;

const state = () => env.USER_STATE.getByName(`org:${user.orgId}:user:${user.userId}`);
const inObject = <T>(work: (storage: DurableObjectStorage) => T | Promise<T>) =>
  runInDurableObject(state(), (_instance, s) => work(s.storage));
const HOUR = 60 * 60 * 1000;

// A stored draft last touched `ago` ms before now.
const draftTouched = (ago: number): Draft => ({
  draft_id: crypto.randomUUID(),
  customer_id: null,
  customer: null,
  items: [{ product_id: productId, product: "Alarm probe", quantity: 1 }],
  updated_at: new Date(Date.now() - ago).toISOString(),
  status: "open",
});

// Runs the object's alarm now. runDurableObjectAlarm runs one only if it is
// set, so set one first: an hour ahead, not "now", because an alarm whose
// time has come fires by itself at once, and would race this call.
async function runAlarmNow(): Promise<boolean> {
  await inObject((s) => s.setAlarm(Date.now() + HOUR));
  return runDurableObjectAlarm(state());
}

beforeAll(async () => {
  user = await signUpAndGetToken("Alma Alarm");
  await withOwnerDb(async (db) => {
    await seedCompany(db, user.orgId);
    productId = (await db.query("select product_id from products where org_id = $1 order by product_id limit 1", [user.orgId])).rows[0].product_id;
  });
});

beforeEach(async () => {
  await callTool(user, "clear_draft", {});
  await inObject((s) => {
    s.kv.delete("writes");
    // Step 16: the read limit keeps the times of recent reads too
    // (view_draft and other read tools), which keep the object alive.
    s.kv.delete("reads");
    return s.deleteAlarm();
  });
});

describe("the draft alarm", () => {
  it("is set 24 hours ahead when the draft changes, and moves on every change", async () => {
    const before = Date.now();
    await callTool(user, "add_to_draft", { product_id: productId, quantity: 1 });
    const first = await inObject((s) => s.getAlarm());
    expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);

    await new Promise((resolve) => setTimeout(resolve, 20));
    await callTool(user, "add_to_draft", { product_id: productId, quantity: 1 });
    expect(await inObject((s) => s.getAlarm())).toBeGreaterThan(first!);
  });

  it("clears a draft untouched for 24 hours, then deletes the object's storage", async () => {
    await inObject((s) => s.kv.put("draft", draftTouched(25 * HOUR)));

    expect(await runAlarmNow()).toBe(true);

    expect(await inObject((s) => [...s.kv.list()])).toEqual([]);
    expect(await inObject((s) => s.getAlarm())).toBeNull();
    // The next call starts the object fresh, for the same user.
    expect((await callTool(user, "view_draft", {})).structuredContent.draft).toBeNull();
  });

  it("keeps a draft touched within 24 hours, and moves the alarm to 24 hours after that touch", async () => {
    const draft = draftTouched(HOUR);
    await inObject((s) => s.kv.put("draft", draft));

    await runAlarmNow();

    expect((await callTool(user, "view_draft", {})).structuredContent.draft).toEqual(draft);
    expect(await inObject((s) => s.getAlarm())).toBe(Date.parse(draft.updated_at) + DRAFT_TTL_MS);
  });

  it("clears a draft stuck 'submitting' for 24 hours too", async () => {
    await inObject((s) => s.kv.put("draft", { ...draftTouched(25 * HOUR), status: "submitting" }));
    await runAlarmNow();
    expect((await callTool(user, "view_draft", {})).structuredContent.draft).toBeNull();
  });

  it("keeps recent rate-limit writes, and comes back once they leave the window", async () => {
    await inObject((s) => s.kv.put("draft", draftTouched(25 * HOUR)));
    await callTool(user, "clear_draft", {}); // a write: counted in the window
    await inObject((s) => s.kv.put("draft", draftTouched(25 * HOUR)));
    const writes = await inObject((s) => s.kv.get<number[]>("writes"));
    expect(writes).toHaveLength(1);

    await runAlarmNow();

    // The old draft is gone, the write stays, and the alarm waits for it.
    expect((await callTool(user, "view_draft", {})).structuredContent.draft).toBeNull();
    expect(await inObject((s) => s.kv.get<number[]>("writes"))).toEqual(writes);
    expect(await inObject((s) => s.getAlarm())).toBe(writes![0]! + WRITE_WINDOW_MS);
  });

  it("can run twice without harm (alarms run at least once)", async () => {
    await inObject((s) => s.kv.put("draft", draftTouched(25 * HOUR)));
    await runAlarmNow();
    await runAlarmNow();
    expect(await inObject((s) => [...s.kv.list()])).toEqual([]);
  });

  it("sets a short alarm after a write when none is set, so counted writes are tidied too", async () => {
    await callTool(user, "clear_draft", {});
    const alarm = await inObject((s) => s.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now() + WRITE_WINDOW_MS);
  });
});
