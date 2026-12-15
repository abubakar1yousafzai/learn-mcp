import type { ClientBase } from "pg";
import { EVENT_LIMITS, type EventName, type EventOccurrence } from "../schemas/events";
import { nextStepMeta } from "./next-step";

// Reading and tidying one company's events in Neon (migration 0017). Every
// function here runs inside forTenant or withTenant, so row-level security
// already limits it to the company; the org_id filters are the second guard.

// ---- cursors -------------------------------------------------------------------------------

// A cursor is opaque to clients: base64url of "v1.<seq>.<ms>", where seq is
// the last event the client has seen and ms when the cursor was made. The
// time is what tells a poller it fell behind the 30-day retention (events it
// never saw may be gone), without keeping anything per client.
export type Cursor = { seq: number; at: number };

export function encodeCursor(cursor: Cursor): string {
  return btoa(`v1.${cursor.seq}.${cursor.at}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// Null for anything that isn't a cursor this server made.
export function decodeCursor(text: string): Cursor | null {
  try {
    const plain = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const match = /^v1\.(\d{1,18})\.(\d{1,15})$/.exec(plain);
    if (!match) return null;
    const seq = Number(match[1]);
    const at = Number(match[2]);
    return Number.isSafeInteger(seq) && Number.isSafeInteger(at) ? { seq, at } : null;
  } catch {
    return null;
  }
}

// ---- reading events ----------------------------------------------------------------------

type Row = { seq: string; event_id: string; name: EventName; data: unknown; created_at: Date };

export type StoredEvent = EventOccurrence & { seq: number };

function toEvent(row: Row): StoredEvent {
  // Written only after its schema passed (src/events/outbox.ts).
  const data = row.data as EventOccurrence["data"];
  return {
    seq: Number(row.seq),
    eventId: row.event_id,
    name: row.name,
    timestamp: row.created_at.toISOString(),
    data,
    // What the model can do about it: one tool call (prompt 5).
    _meta: nextStepMeta(row.name, data),
  };
}

// The newest event's number for this company (0 if none): where a poll that
// starts "from now" begins.
export async function latestSeq(db: ClientBase, orgId: string): Promise<number> {
  const { rows } = await db.query<{ seq: string | null }>("select max(seq) as seq from event_outbox where org_id = $1", [orgId]);
  return Number(rows[0]?.seq ?? 0);
}

export type EventQuery = {
  name?: EventName;
  afterSeq: number;
  // Only events written at or after this time (maxAgeMs).
  since?: Date;
  // order.created's min_total argument.
  minTotal?: number;
  limit: number;
};

// Events after a cursor, oldest first, at most `limit`, and whether more wait.
export async function readEvents(db: ClientBase, orgId: string, query: EventQuery): Promise<{ events: StoredEvent[]; hasMore: boolean }> {
  const { rows } = await db.query<Row>(
    `select seq, event_id, name, data, created_at
       from event_outbox
      where org_id = $1
        and seq > $2
        and ($3::text is null or name = $3)
        and ($4::timestamptz is null or created_at >= $4)
        and ($5::numeric is null or (data ->> 'total')::numeric >= $5)
      order by seq
      limit $6`,
    [orgId, query.afterSeq, query.name ?? null, query.since ?? null, query.minTotal ?? null, query.limit + 1],
  );
  return { events: rows.slice(0, query.limit).map(toEvent), hasMore: rows.length > query.limit };
}

// The newest events, newest first (list_recent_events with no cursor).
export async function readLatestEvents(db: ClientBase, orgId: string, name: EventName | undefined, limit: number): Promise<StoredEvent[]> {
  const { rows } = await db.query<Row>(
    `select seq, event_id, name, data, created_at
       from event_outbox
      where org_id = $1 and ($2::text is null or name = $2)
      order by seq desc
      limit $3`,
    [orgId, name ?? null, limit],
  );
  return rows.map(toEvent);
}

// ---- delivering ---------------------------------------------------------------------------

// What the consumer still has to deliver, oldest first.
export async function unpublishedEvents(db: ClientBase, orgId: string, limit: number): Promise<StoredEvent[]> {
  const { rows } = await db.query<Row>(
    `select seq, event_id, name, data, created_at
       from event_outbox
      where org_id = $1 and published_at is null
      order by seq
      limit $2`,
    [orgId, limit],
  );
  return rows.map(toEvent);
}

// Marks events delivered, and drops published events past the retention, so
// the outbox doesn't grow forever. Both are cheap on the indexes.
export async function markPublished(db: ClientBase, orgId: string, seqs: number[]): Promise<void> {
  if (seqs.length > 0) {
    await db.query("update event_outbox set published_at = now() where org_id = $1 and seq = any($2::bigint[]) and published_at is null", [
      orgId,
      seqs,
    ]);
  }
  await db.query(
    `delete from event_outbox
      where org_id = $1 and published_at is not null and created_at < now() - ($2::bigint * interval '1 millisecond')`,
    [orgId, EVENT_LIMITS.retentionMs],
  );
}

// ---- who is subscribed (the index; the subscriptions are in UserState) -----------------

export async function subscribersFor(db: ClientBase, orgId: string, names: EventName[]): Promise<{ userId: string; name: EventName }[]> {
  const { rows } = await db.query<{ user_id: string; name: EventName }>(
    "select user_id, name from event_subscribers where org_id = $1 and name = any($2::text[]) order by user_id, name",
    [orgId, names],
  );
  return rows.map((row) => ({ userId: row.user_id, name: row.name }));
}

export async function addSubscriber(db: ClientBase, orgId: string, userId: string, name: EventName): Promise<void> {
  await db.query("insert into event_subscribers (org_id, user_id, name) values ($1, $2, $3) on conflict do nothing", [orgId, userId, name]);
}

// One user's index rows: some names, or every name when `names` is omitted.
export async function removeSubscriber(db: ClientBase, orgId: string, userId: string, names?: EventName[]): Promise<void> {
  await db.query("delete from event_subscribers where org_id = $1 and user_id = $2 and ($3::text[] is null or name = any($3::text[]))", [
    orgId,
    userId,
    names ?? null,
  ]);
}
