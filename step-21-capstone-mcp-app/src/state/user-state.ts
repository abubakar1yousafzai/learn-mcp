import { DurableObject } from "cloudflare:workers";

// One Durable Object per signed-in user in one company, named
// org:<orgId>:user:<userId> (src/state/user-state-client.ts). It holds that
// user's small, strongly consistent state: today the write and read rate
// limits. The purchase-order draft (the Durable Objects extra, NOTES.md) is
// added here in instruction 6. It is not a business database: everything
// that is a record lives in Neon.
//
// Why a Durable Object and not the Worker's memory or KV: a Worker keeps
// nothing between requests (book lesson 17.4), and KV can be up to a minute
// stale. An object runs one request at a time, so "read, change, write" on
// its storage never races another call from the same user, whichever chat or
// client (Claude, ChatGPT) that call comes from. Every method below reads,
// changes and writes with no `await` in between, so each one is all or
// nothing. The object never calls Neon itself.
//
// The /mcp handler stays stateless (createMcpHandler, src/handler.ts). This
// object holds no MCP server or session: tools call it by RPC
// (`await stub.method(...)`) like any other store.
//
// Storage: SQLite-backed (exports.durableObject with storage "sqlite" in cloudflare.config.ts),
// read and written with the synchronous KV API (ctx.storage.kv). Only this
// object can see its storage.

// Who this object belongs to. Every method takes the caller's pair, from the
// verified tenant context, and checks it against the one stored on the first
// call.
export type StateOwner = { orgId: string; userId: string };

export type WriteCheck = { allowed: true } | { allowed: false; retry_after_seconds: number; limit: number };

const OWNER_KEY = "owner";
const WRITES_KEY = "writes";
const READS_KEY = "reads";

// The rate limits: at most WRITE_LIMIT_PER_MINUTE (20, from
// cloudflare.config.ts) write-tool calls and READ_LIMIT_PER_MINUTE (60) reads
// per user in any minute. A sliding window: the object keeps the times of the
// user's last allowed calls, so 20 calls in the last second of one minute and
// 20 more in the first second of the next can't both pass, as they could with
// a fixed "per calendar minute" counter.
export const WRITE_WINDOW_MS = 60_000;
const DEFAULT_WRITE_LIMIT = 20;
const DEFAULT_READ_LIMIT = 60;

// The two limits: write tools and write methods count as "write", read
// tools and every other /mcp method as "read".
export type LimitBucket = "write" | "read";
const BUCKET_KEYS: Record<LimitBucket, string> = { write: WRITES_KEY, read: READS_KEY };

// The limit from the Worker's vars. Anything that isn't a whole number from 1
// up falls back to the default, so a typo can't switch the limit off. The
// tests set a high one (vitest.config.ts), because they make many calls per
// minute on purpose; the rate-limit tests fill the window themselves.
function limitOf(env: Env, bucket: LimitBucket): number {
  const n = Number(bucket === "write" ? env.WRITE_LIMIT_PER_MINUTE : env.READ_LIMIT_PER_MINUTE);
  return Number.isInteger(n) && n >= 1 ? n : bucket === "write" ? DEFAULT_WRITE_LIMIT : DEFAULT_READ_LIMIT;
}

export class UserState extends DurableObject<Env> {
  // Defence in depth. The name already comes only from the verified company
  // and user (tenantObjectName), so the right caller always reaches the right
  // object. If a bug ever built a wrong name, this check stops one user from
  // reading or changing another user's state: the object remembers its first
  // owner and refuses anyone else.
  protected claim(caller: StateOwner): StateOwner {
    const kv = this.ctx.storage.kv;
    const stored = kv.get<StateOwner>(OWNER_KEY);
    if (stored === undefined) {
      const owner = { orgId: caller.orgId, userId: caller.userId };
      kv.put(OWNER_KEY, owner);
      return owner;
    }
    if (stored.orgId !== caller.orgId || stored.userId !== caller.userId) {
      throw new Error("This user state belongs to someone else.");
    }
    return stored;
  }

  // Confirms the caller owns this object and returns the owner it stores.
  owner(caller: StateOwner): StateOwner {
    return this.claim(caller);
  }

  // Counts one write for this user, if the limit allows it. Called at the
  // start of every write tool, before it changes anything.
  async hitWrite(caller: StateOwner): Promise<WriteCheck> {
    return this.hitLimit(caller, "write");
  }

  // The sliding window for either limit. Read, decide and write happen with
  // no await between them, and the object runs one call at a time, so two
  // calls arriving together (two chats, Claude and ChatGPT) can't both take
  // the last place. A refused call is not counted, so waiting the time it
  // gives is always enough.
  async hitLimit(caller: StateOwner, bucket: LimitBucket): Promise<WriteCheck> {
    this.claim(caller);
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const limit = limitOf(this.env, bucket);
    const key = BUCKET_KEYS[bucket];
    const recent = (kv.get<number[]>(key) ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
    if (recent.length >= limit) {
      // Places free up as the oldest calls leave the window. The one that
      // frees a place is the (length - limit + 1)th oldest.
      const sorted = [...recent].sort((a, b) => a - b);
      const frees = sorted[recent.length - limit]!;
      return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil((frees + WRITE_WINDOW_MS - now) / 1000)), limit };
    }
    kv.put(key, [...recent, now]);
    // Make sure an alarm will tidy up once this call leaves the window, so an
    // object that only ever counted calls doesn't keep them forever.
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + WRITE_WINDOW_MS);
    return { allowed: true };
  }

  // The alarm. Cloudflare wakes the object at the time set by setAlarm, even
  // if no request has come since, and runs this. It runs at least once (a
  // retry after a crash can run it twice), so it only looks at what is stored
  // now: it comes back when the newest counted call leaves the window, and
  // with nothing left it deletes all its storage. The object then costs
  // nothing, and the next call from this user starts it fresh.
  async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const due: number[] = [];
    for (const key of [WRITES_KEY, READS_KEY]) {
      const calls = (kv.get<number[]>(key) ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
      if (calls.length > 0) due.push(Math.max(...calls) + WRITE_WINDOW_MS);
    }
    if (due.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...due));
      return;
    }
    // Nothing left worth keeping. deleteAll also removes the alarm.
    await this.ctx.storage.deleteAll();
  }
}
