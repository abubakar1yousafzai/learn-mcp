import { DurableObject } from "cloudflare:workers";
import { type Draft, DRAFT_MAX_LINES, DRAFT_MAX_QUANTITY } from "../schemas/draft";

// One Durable Object per signed-in user in one company, named
// org:<orgId>:user:<userId> (src/state/user-state-client.ts). It holds that
// user's small, strongly consistent state: the draft order (step 11, prompt 4)
// and the write rate limit (prompt 5). It is not a business database: orders
// live in Neon.
//
// Why a Durable Object and not the Worker's memory or KV: a Worker keeps
// nothing between requests (book lesson 17.4), and KV can be up to a minute
// stale. An object runs one request at a time, so "read, change, write" on
// its storage never races another call from the same user, whichever chat or
// client (Claude, ChatGPT) that call comes from. Every method below reads,
// changes and writes with no `await` in between, so each one is all or
// nothing. The object never calls Neon itself: the tools do, between calls.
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

// What add_to_draft asks for. Names come from Neon (the tool looked the ids
// up in the caller's company before calling), kept only to show the draft.
export type DraftAddition = {
  customer?: { id: number; name: string };
  product: { id: number; name: string };
  quantity: number;
};

export type AddResult = { ok: true; draft: Draft } | { ok: false; reason: string };
export type SubmitStart =
  | { kind: "empty" }
  | { kind: "no_customer"; draft: Draft }
  | { kind: "ready"; draft: Draft & { customer_id: number } };

export type WriteCheck = { allowed: true } | { allowed: false; retry_after_seconds: number; limit: number };

const OWNER_KEY = "owner";
const DRAFT_KEY = "draft";
const WRITES_KEY = "writes";

// The write rate limit (step 11, prompt 5): at most WRITE_LIMIT_PER_MINUTE
// (20, from cloudflare.config.ts) write-tool calls per user in any minute. A
// sliding window: the object keeps the times of the user's last allowed
// writes, so 20 calls in the last second of one minute and 20 more in the
// first second of the next can't both pass, as they could with a fixed
// "per calendar minute" counter.
export const WRITE_WINDOW_MS = 60_000;

// A draft nobody has touched for this long is cleared by the object's alarm
// (step 11, prompt 6), so abandoned drafts don't sit in storage forever.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WRITE_LIMIT = 20;

// The limit from the Worker's vars. Anything that isn't a whole number from 1
// up falls back to 20, so a typo can't switch the limit off. The tests set a
// high one (vitest.config.ts), because they make many writes per minute on
// purpose; the rate-limit tests fill the window themselves.
function writeLimit(env: Env): number {
  const n = Number(env.WRITE_LIMIT_PER_MINUTE);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_WRITE_LIMIT;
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
  // start of every write tool, before it changes anything. Read, decide and
  // write happen with no await between them, and the object runs one call at
  // a time, so two calls arriving together (two chats, Claude and ChatGPT)
  // can't both take the last place. A refused call is not counted, so
  // waiting the time it gives is always enough.
  async hitWrite(caller: StateOwner): Promise<WriteCheck> {
    this.claim(caller);
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const limit = writeLimit(this.env);
    const recent = (kv.get<number[]>(WRITES_KEY) ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
    if (recent.length >= limit) {
      // Places free up as the oldest writes leave the window. The one that
      // frees a place is the (length - limit + 1)th oldest.
      const sorted = [...recent].sort((a, b) => a - b);
      const frees = sorted[recent.length - limit]!;
      return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil((frees + WRITE_WINDOW_MS - now) / 1000)), limit };
    }
    kv.put(WRITES_KEY, [...recent, now]);
    // Make sure an alarm will tidy up once this write leaves the window, so
    // an object that only ever counted writes doesn't keep them forever. An
    // alarm already set (a draft's, 24 hours out) is later and does it too.
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + WRITE_WINDOW_MS);
    return { allowed: true };
  }

  private readDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT_KEY) ?? null;
  }

  // Every change to the draft moves its alarm to 24 hours from now. One
  // alarm per object: setAlarm replaces the earlier one, so touching the
  // draft always pushes the cleanup back.
  private async saveDraft(draft: Draft): Promise<Draft> {
    const now = Date.now();
    const saved = { ...draft, updated_at: new Date(now).toISOString() };
    this.ctx.storage.kv.put(DRAFT_KEY, saved);
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return saved;
  }

  viewDraft(caller: StateOwner): Draft | null {
    this.claim(caller);
    return this.readDraft();
  }

  // Adds a product (or more of one already there) and, if given, sets the
  // customer. Starts a draft with a new id when there is none.
  async addItem(caller: StateOwner, add: DraftAddition): Promise<AddResult> {
    this.claim(caller);
    const current = this.readDraft();
    if (current?.status === "submitting") {
      return {
        ok: false,
        reason:
          "This draft is being submitted and can't change now. Call submit_draft again to finish it " +
          "(it can't make the order twice), or clear_draft to start over.",
      };
    }
    const draft: Draft = current ?? {
      draft_id: crypto.randomUUID(),
      customer_id: null,
      customer: null,
      items: [],
      updated_at: "",
      status: "open",
    };

    const items = draft.items.map((line) => ({ ...line }));
    const line = items.find((l) => l.product_id === add.product.id);
    if (line) {
      if (line.quantity + add.quantity > DRAFT_MAX_QUANTITY) {
        return {
          ok: false,
          reason: `The draft already has ${line.quantity} of ${line.product}; adding ${add.quantity} would pass ${DRAFT_MAX_QUANTITY} per line. Nothing changed.`,
        };
      }
      line.quantity += add.quantity;
    } else {
      if (items.length >= DRAFT_MAX_LINES) {
        return { ok: false, reason: `The draft already has ${DRAFT_MAX_LINES} products, the most one order can have. Submit it first, then start another. Nothing changed.` };
      }
      items.push({ product_id: add.product.id, product: add.product.name, quantity: add.quantity });
    }

    const customer = add.customer ? { customer_id: add.customer.id, customer: add.customer.name } : {};
    return { ok: true, draft: await this.saveDraft({ ...draft, ...customer, items }) };
  }

  // Removes the draft. Returns whether there was one.
  clearDraft(caller: StateOwner): boolean {
    this.claim(caller);
    const had = this.readDraft() !== null;
    this.ctx.storage.kv.delete(DRAFT_KEY);
    return had;
  }

  // First half of submit_draft: hands back the draft to save and marks it
  // "submitting", so it can't change while Neon saves it. A draft that is
  // already submitting (an earlier submit whose result was lost) is handed
  // back as is, with the same draft_id, so Neon finds the order it made.
  async startSubmit(caller: StateOwner): Promise<SubmitStart> {
    this.claim(caller);
    const draft = this.readDraft();
    if (!draft || draft.items.length === 0) return { kind: "empty" };
    if (draft.customer_id === null) return { kind: "no_customer", draft };
    const submitting = draft.status === "submitting" ? draft : await this.saveDraft({ ...draft, status: "submitting" });
    return { kind: "ready", draft: { ...submitting, customer_id: draft.customer_id } };
  }

  // Second half, after Neon has committed the order: the draft goes. Only
  // the draft that was submitted (same id), never a newer one.
  finishSubmit(caller: StateOwner, draftId: string): void {
    this.claim(caller);
    if (this.readDraft()?.draft_id === draftId) this.ctx.storage.kv.delete(DRAFT_KEY);
  }

  // Neon refused the order (an unknown product, say): nothing was saved, so
  // the draft opens again for the user to fix.
  async abortSubmit(caller: StateOwner, draftId: string): Promise<Draft | null> {
    this.claim(caller);
    const draft = this.readDraft();
    if (draft?.draft_id !== draftId) return draft;
    return this.saveDraft({ ...draft, status: "open" });
  }

  // The alarm (step 11, prompt 6). Cloudflare wakes the object at the time
  // set by setAlarm, even if no request has come for a day, and runs this.
  // It runs at least once (a retry after a crash can run it twice), so it
  // only ever looks at what is stored now and does what is still due:
  //   - a draft touched less than 24 hours ago stays, and the alarm moves to
  //     24 hours after that touch;
  //   - an older draft is cleared, even one stuck "submitting" (if Neon had
  //     saved it, the order is there; submit_draft only ever adds);
  //   - with no draft left, the object waits for its last write to leave the
  //     rate-limit window, then deletes all its storage. It then costs
  //     nothing, and the next call from this user starts it fresh.
  async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();

    const draft = this.readDraft();
    if (draft) {
      const due = Date.parse(draft.updated_at) + DRAFT_TTL_MS;
      if (due > now) {
        await this.ctx.storage.setAlarm(due);
        return;
      }
      kv.delete(DRAFT_KEY);
      const owner = kv.get<StateOwner>(OWNER_KEY);
      // Ids only, never what was in the draft.
      console.log(JSON.stringify({ event: "draft_expired", orgId: owner?.orgId ?? null, userId: owner?.userId ?? null, draftId: draft.draft_id }));
    }

    const writes = (kv.get<number[]>(WRITES_KEY) ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
    if (writes.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(...writes) + WRITE_WINDOW_MS);
      return;
    }
    // Nothing left worth keeping. deleteAll also removes the alarm.
    await this.ctx.storage.deleteAll();
  }
}
