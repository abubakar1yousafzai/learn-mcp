import { DurableObject } from "cloudflare:workers";
import { matchesArguments } from "../events/match";
import { sendWebhook, webhookId } from "../events/webhook";
import { type Draft, DRAFT_MAX_LINES, DRAFT_MAX_QUANTITY } from "../schemas/draft";
import { EVENT_LIMITS, type EventName, type EventOccurrence } from "../schemas/events";

// One Durable Object per signed-in user in one company, named
// org:<orgId>:user:<userId> (src/state/user-state-client.ts). It holds that
// user's small, strongly consistent state: the draft order (step 11, prompt 4),
// the write rate limit (prompt 5) and, from step 15, the user's webhook
// subscriptions to events, with a note of what each one has already been
// sent. It is not a business database: orders and events live in Neon.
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
const READS_KEY = "reads";
// Step 15: sub:<subscription id> holds a webhook subscription, and
// delivered:<subscription id>:<event id> says that event reached it.
const SUB_PREFIX = "sub:";
const DELIVERED_PREFIX = "delivered:";
// How long a "delivered" note is kept. An event is delivered within minutes
// of being written (queue retries, the sweeper), so a week is plenty to
// catch a duplicate, and the notes don't pile up forever.
export const DELIVERED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// One webhook subscription (the Events extension, step 15). The URL and the
// secret live only here, in this user's own object, never in Neon or a log.
// The id is a hash of (company, user, URL, event, arguments), so the same
// subscription made twice is one subscription, refreshed (src/events/subscriptions.ts).
export type WebhookSubscription = {
  id: string;
  name: EventName;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  createdAt: number;
  expiresAt: number;
};

// What a caller may see of a subscription: never its secret.
export type SubscriptionInfo = Omit<WebhookSubscription, "secret">;

export type PutSubscriptionResult = { ok: true; created: boolean } | { ok: false; reason: string };

// One event to deliver, as the consumer read it from the outbox, with the
// cursor a webhook receiver may keep.
export type EventToDeliver = EventOccurrence & { cursor: string };

export type DeliveryReport = {
  delivered: number;
  skipped: number; // already delivered before (a duplicate queue message)
  failed: number; // to try again with the queue's retry
  ended: { id: string; name: EventName; reason: string }[]; // removed: 410 Gone or the URL now fails its checks
  namesLeft: EventName[]; // the events this user still has a subscription to
};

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
// Step 16: reads were unlimited, and some cost real money or database time
// (find_products and search_sales_policy call Workers AI; the reports read
// many rows). 60 per user per minute is far above what a person in a chat
// needs, and stops a looping assistant from running up the bill.
const DEFAULT_READ_LIMIT = 60;

// The two limits: write tools and write methods count as "write", read
// tools and every other /mcp method as "read".
export type LimitBucket = "write" | "read";
const BUCKET_KEYS: Record<LimitBucket, string> = { write: WRITES_KEY, read: READS_KEY };

// The limit from the Worker's vars. Anything that isn't a whole number from 1
// up falls back to 20, so a typo can't switch the limit off. The tests set a
// high one (vitest.config.ts), because they make many writes per minute on
// purpose; the rate-limit tests fill the window themselves.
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
  // start of every write tool, before it changes anything. Read, decide and
  // write happen with no await between them, and the object runs one call at
  // a time, so two calls arriving together (two chats, Claude and ChatGPT)
  // can't both take the last place. A refused call is not counted, so
  // waiting the time it gives is always enough.
  async hitWrite(caller: StateOwner): Promise<WriteCheck> {
    return this.hitLimit(caller, "write");
  }

  // The same sliding window for either limit (step 16 added "read").
  async hitLimit(caller: StateOwner, bucket: LimitBucket): Promise<WriteCheck> {
    this.claim(caller);
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const limit = limitOf(this.env, bucket);
    const key = BUCKET_KEYS[bucket];
    const recent = (kv.get<number[]>(key) ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
    if (recent.length >= limit) {
      // Places free up as the oldest writes leave the window. The one that
      // frees a place is the (length - limit + 1)th oldest.
      const sorted = [...recent].sort((a, b) => a - b);
      const frees = sorted[recent.length - limit]!;
      return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil((frees + WRITE_WINDOW_MS - now) / 1000)), limit };
    }
    kv.put(key, [...recent, now]);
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

  // ---- webhook subscriptions (step 15) ----------------------------------------------

  private subscriptions(): WebhookSubscription[] {
    return [...this.ctx.storage.kv.list<WebhookSubscription>({ prefix: SUB_PREFIX })].map(([, sub]) => sub);
  }

  private activeSubscriptions(now: number): WebhookSubscription[] {
    return this.subscriptions().filter((sub) => sub.expiresAt > now);
  }

  // An alarm no later than `at`, so expiry and tidying happen even if the
  // user never calls again. One alarm per object: only ever moved earlier here.
  private async alarmBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  getSubscription(caller: StateOwner, id: string): SubscriptionInfo | null {
    this.claim(caller);
    const sub = this.ctx.storage.kv.get<WebhookSubscription>(SUB_PREFIX + id);
    if (!sub || sub.expiresAt <= Date.now()) return null;
    const { secret: _secret, ...info } = sub;
    return info;
  }

  // Creates or refreshes one subscription (same id: new expiry and secret).
  async putSubscription(caller: StateOwner, sub: WebhookSubscription): Promise<PutSubscriptionResult> {
    this.claim(caller);
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const existing = kv.get<WebhookSubscription>(SUB_PREFIX + sub.id);
    if (!existing && this.activeSubscriptions(now).length >= EVENT_LIMITS.maxSubscriptionsPerUser) {
      return {
        ok: false,
        reason: `You already have ${EVENT_LIMITS.maxSubscriptionsPerUser} webhook subscriptions, the most one user may hold. Unsubscribe from one first.`,
      };
    }
    kv.put(SUB_PREFIX + sub.id, { ...sub, createdAt: existing?.createdAt ?? sub.createdAt });
    await this.alarmBy(sub.expiresAt);
    return { ok: true, created: !existing };
  }

  // Removes one subscription and its delivery notes. Returns whether it
  // existed, and whether the user still has any other for the same event
  // (if not, the caller removes them from the Neon index for that event).
  removeSubscription(caller: StateOwner, id: string): { removed: boolean; stillSubscribed: boolean; name: EventName | null } {
    this.claim(caller);
    const kv = this.ctx.storage.kv;
    const sub = kv.get<WebhookSubscription>(SUB_PREFIX + id);
    if (!sub) return { removed: false, stillSubscribed: false, name: null };
    this.dropSubscription(sub.id);
    const now = Date.now();
    return { removed: true, stillSubscribed: this.activeSubscriptions(now).some((s) => s.name === sub.name), name: sub.name };
  }

  private dropSubscription(id: string): void {
    const kv = this.ctx.storage.kv;
    kv.delete(SUB_PREFIX + id);
    for (const [key] of kv.list({ prefix: `${DELIVERED_PREFIX}${id}:` })) kv.delete(key);
  }

  // The events queue's consumer calls this for each subscribed user, after
  // it has checked that the user is still a member of the company. Each
  // event goes to each of the user's live subscriptions it matches, once:
  //
  //   - "delivered:<sub>:<event>" is written BEFORE the request goes out and
  //     removed again if it fails. The object runs one call at a time, but
  //     lets another in while this one waits on the network, so a duplicate
  //     queue message arriving mid-send sees the note and skips instead of
  //     sending a second copy. Delivery stays at least once (a crash after
  //     the send but before the note is kept can repeat it), so the receiver
  //     also dedupes, on webhook-id or eventId, as the spec says.
  //   - a 410 Gone, or a URL that now fails its checks (it moved to a
  //     private address), ends that subscription for good;
  //   - anything else that fails is counted, and the consumer retries the
  //     whole message later: what was delivered is skipped then.
  async deliverEvents(caller: StateOwner, events: EventToDeliver[]): Promise<DeliveryReport> {
    this.claim(caller);
    const kv = this.ctx.storage.kv;
    const report: DeliveryReport = { delivered: 0, skipped: 0, failed: 0, ended: [], namesLeft: [] };

    for (const sub of this.activeSubscriptions(Date.now())) {
      for (const event of events) {
        if (event.name !== sub.name || !matchesArguments(sub.name, sub.arguments, event.data)) continue;
        // Ended earlier in this same call (a 410 on a previous event).
        if (!kv.get(SUB_PREFIX + sub.id)) break;
        const note = `${DELIVERED_PREFIX}${sub.id}:${event.eventId}`;
        if (kv.get(note) !== undefined) {
          report.skipped++;
          continue;
        }
        kv.put(note, Date.now());
        const result = await sendWebhook({
          url: sub.url,
          secret: sub.secret,
          subscriptionId: sub.id,
          webhookId: await webhookId(sub.id, event.eventId),
          body: event,
        });
        if (result.kind === "delivered") {
          report.delivered++;
          continue;
        }
        kv.delete(note);
        if (result.kind === "gone") {
          this.dropSubscription(sub.id);
          report.ended.push({ id: sub.id, name: sub.name, reason: result.reason });
          break;
        }
        report.failed++;
      }
    }

    await this.alarmBy(Date.now() + DELIVERED_TTL_MS);
    report.namesLeft = [...new Set(this.activeSubscriptions(Date.now()).map((sub) => sub.name))];
    return report;
  }

  // The user is no longer a member of the company: every subscription ends.
  // Each receiver is told so (best effort, the spec's "terminated" message)
  // before the subscription is removed. Returns how many there were.
  async endAllSubscriptions(caller: StateOwner, reason: string): Promise<number> {
    this.claim(caller);
    const subs = this.subscriptions();
    for (const sub of subs) {
      await sendWebhook({
        url: sub.url,
        secret: sub.secret,
        subscriptionId: sub.id,
        webhookId: `msg_end_${crypto.randomUUID().replaceAll("-", "")}`,
        body: { type: "terminated", error: { code: -32024, message: reason } },
      }).catch(() => undefined);
      this.dropSubscription(sub.id);
    }
    return subs.length;
  }

  // The alarm (step 11, prompt 6). Cloudflare wakes the object at the time
  // set by setAlarm, even if no request has come for a day, and runs this.
  // It runs at least once (a retry after a crash can run it twice), so it
  // only ever looks at what is stored now and does what is still due:
  //   - a draft touched less than 24 hours ago stays, and the alarm moves to
  //     24 hours after that touch;
  //   - an older draft is cleared, even one stuck "submitting" (if Neon had
  //     saved it, the order is there; submit_draft only ever adds);
  //   - webhook subscriptions past their expiry end, and delivery notes
  //     older than a week go (step 15);
  //   - the alarm comes back at the earliest thing still waiting (a draft's
  //     24 hours, the rate-limit window, a subscription's expiry, a note's
  //     week). With nothing left, the object deletes all its storage. It
  //     then costs nothing, and the next call from this user starts it fresh.
  async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const owner = kv.get<StateOwner>(OWNER_KEY);
    // When the alarm must come back, for each thing still waiting.
    const due: number[] = [];

    const draft = this.readDraft();
    if (draft) {
      const draftDue = Date.parse(draft.updated_at) + DRAFT_TTL_MS;
      if (draftDue > now) {
        due.push(draftDue);
      } else {
        kv.delete(DRAFT_KEY);
        // Ids only, never what was in the draft.
        console.log(JSON.stringify({ event: "draft_expired", orgId: owner?.orgId ?? null, userId: owner?.userId ?? null, draftId: draft.draft_id }));
      }
    }

    for (const key of [WRITES_KEY, READS_KEY]) {
      const calls = (kv.get<number[]>(key) ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
      if (calls.length > 0) due.push(Math.max(...calls) + WRITE_WINDOW_MS);
    }

    // Step 15: subscriptions nobody refreshed end at their expiry, and
    // delivery notes go after a week.
    for (const sub of this.subscriptions()) {
      if (sub.expiresAt <= now) {
        this.dropSubscription(sub.id);
        console.log(JSON.stringify({ event: "subscription_expired", orgId: owner?.orgId ?? null, userId: owner?.userId ?? null, subscriptionId: sub.id }));
      } else {
        due.push(sub.expiresAt);
      }
    }
    for (const [key, at] of kv.list<number>({ prefix: DELIVERED_PREFIX })) {
      if (at + DELIVERED_TTL_MS <= now) kv.delete(key);
      else due.push(at + DELIVERED_TTL_MS);
    }

    if (due.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...due));
      return;
    }
    // Nothing left worth keeping. deleteAll also removes the alarm.
    await this.ctx.storage.deleteAll();
  }
}
