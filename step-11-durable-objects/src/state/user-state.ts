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
// Storage: SQLite-backed (the wrangler migration says new_sqlite_classes),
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

const OWNER_KEY = "owner";
const DRAFT_KEY = "draft";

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

  private readDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT_KEY) ?? null;
  }

  private saveDraft(draft: Draft): Draft {
    const saved = { ...draft, updated_at: new Date().toISOString() };
    this.ctx.storage.kv.put(DRAFT_KEY, saved);
    return saved;
  }

  viewDraft(caller: StateOwner): Draft | null {
    this.claim(caller);
    return this.readDraft();
  }

  // Adds a product (or more of one already there) and, if given, sets the
  // customer. Starts a draft with a new id when there is none.
  addItem(caller: StateOwner, add: DraftAddition): AddResult {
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
    return { ok: true, draft: this.saveDraft({ ...draft, ...customer, items }) };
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
  startSubmit(caller: StateOwner): SubmitStart {
    this.claim(caller);
    const draft = this.readDraft();
    if (!draft || draft.items.length === 0) return { kind: "empty" };
    if (draft.customer_id === null) return { kind: "no_customer", draft };
    const submitting = draft.status === "submitting" ? draft : this.saveDraft({ ...draft, status: "submitting" });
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
  abortSubmit(caller: StateOwner, draftId: string): Draft | null {
    this.claim(caller);
    const draft = this.readDraft();
    if (draft?.draft_id !== draftId) return draft;
    return this.saveDraft({ ...draft, status: "open" });
  }
}
