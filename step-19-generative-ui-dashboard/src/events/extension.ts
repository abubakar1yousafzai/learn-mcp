import {
  MissingRequiredClientCapabilityError,
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { errorForLog } from "../db/log-error";
import { forTenant } from "../db/tenant";
import { clientDeclares } from "../extensions/client";
import {
  EVENT_LIMITS,
  EVENTS,
  EVENTS_EXTENSION_ID,
  type EventName,
  type EventOccurrence,
  listEventsParamsSchema,
  pollEventsParamsSchema,
  subscribeParamsSchema,
  unsubscribeParamsSchema,
} from "../schemas/events";
import { userStateFor } from "../state/user-state-client";
import { tenantOf } from "../tenant/context";
import { eventDescriptors } from "./definitions";
import { canonicalArguments } from "./match";
import { addSubscriber, decodeCursor, encodeCursor, latestSeq, readEvents, removeSubscriber } from "./store";
import { checkCallbackUrl, secretBytes, verifyEndpoint } from "./webhook";
import { untrustedMeta } from "../tools/untrusted";

// The MCP Events extension (io.modelcontextprotocol/events, Beta), step 15.
//
// SDK v2 (2.4.0, and 2.5.0) has no EventsExtension helper, and the
// extension's own repository has no SDK yet, so, like the Tasks extension
// (src/tasks/extension.ts), this file declares the capability (server/discover
// then shows it) and answers the extension's methods as custom methods:
//
//   events/list         which events exist (src/events/definitions.ts)
//   events/poll         the caller's company's events after a cursor
//   events/subscribe    a webhook subscription, kept in the caller's own
//                       UserState object, and a row in the subscriber index
//   events/unsubscribe  the same, removed
//
// Not offered: events/stream (push), see NOTES.md. The SDK answers it with
// -32601 (method not found).
//
// listChanged is false: the two events are fixed in code, so the list only
// changes with a deploy, and there is no notifications/events/list_changed.
//
// Who may do what: any member of a company may poll or subscribe to its
// events, as any member can already read its orders. The company comes only
// from the verified token (tenantOf), never from the params, and every read
// goes through forTenant, so a caller can only ever see their own company's
// events, whatever they send.

// Every events method refuses a client that didn't declare the extension,
// with -32021 (missing required client capability), as the extension
// requires.
function requireEvents(ctx: ServerContext): void {
  if (!clientDeclares(ctx, EVENTS_EXTENSION_ID)) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } } });
  }
}

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

// The spec's provisional codes for the webhook errors (SEP-3415).
const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

const unavailable = (event: string, error: unknown) => {
  console.error(JSON.stringify({ event, error: errorForLog(error) }));
  return new ProtocolError(ProtocolErrorCode.InternalError, "Events could not be reached just now. Try again in a few seconds.");
};

// The subscription arguments, checked against the event's own schema.
function parseArguments(name: EventName, args: Record<string, unknown>): Record<string, unknown> {
  const parsed = EVENTS[name].arguments.safeParse(args);
  if (!parsed.success) {
    throw invalid(`Invalid arguments for ${name}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  }
  return parsed.data;
}

// The spec's derived subscription id: a hash of who subscribed (company and
// user), where to (the URL), to what (event and arguments). The same
// subscription made again gets the same id, so subscribing is an idempotent
// refresh, and two users (or two companies) can never share one.
async function subscriptionId(orgId: string, userId: string, url: string, name: EventName, args: Record<string, unknown>): Promise<string> {
  const key = [orgId, userId, url, name, canonicalArguments(args)].join("\n");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return `sub_${btoa(String.fromCharCode(...digest.slice(0, 18))).replaceAll("+", "-").replaceAll("/", "_")}`;
}

// The granted lifetime: 7 days by default, between an hour and 30 days, and
// 30 days for a client that asks for none (null): every subscription ends
// unless it is refreshed.
function grantedTtl(requested: number | null | undefined): number {
  if (requested === undefined) return EVENT_LIMITS.defaultTtlMs;
  if (requested === null) return EVENT_LIMITS.maxTtlMs;
  return Math.min(EVENT_LIMITS.maxTtlMs, Math.max(EVENT_LIMITS.minTtlMs, requested));
}

export function registerEvents(server: McpServer): void {
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: { listChanged: false } } });

  // events/list: the same answer for every caller. It names what can happen,
  // never anything that has happened, so it reads no company data.
  server.server.setRequestHandler("events/list", { params: listEventsParamsSchema }, async ({ cursor }, ctx) => {
    requireEvents(ctx);
    // Every event fits on one page, so no cursor is ever handed out.
    if (cursor !== undefined) throw invalid("Unknown cursor: events/list has only one page. Call it without a cursor.");
    return { events: eventDescriptors() };
  });

  // events/poll: the caller's company's events after a cursor, oldest first.
  // The server keeps nothing per poller: the cursor says where it was.
  server.server.setRequestHandler("events/poll", { params: pollEventsParamsSchema }, async (params, ctx) => {
    requireEvents(ctx);
    const args = parseArguments(params.name, params.arguments);
    const { orgId } = tenantOf(ctx);
    const now = Date.now();

    let cursor = null;
    if (params.cursor !== null && params.cursor !== undefined) {
      cursor = decodeCursor(params.cursor);
      if (!cursor) throw invalid("Unknown cursor. Start again with cursor: null.");
    }
    // A cursor older than the retention: events it never saw may be gone.
    const truncated = cursor !== null && cursor.at < now - EVENT_LIMITS.retentionMs;
    const since = params.maxAgeMs === undefined ? undefined : new Date(now - params.maxAgeMs);
    const limit = params.maxEvents ?? EVENT_LIMITS.maxEvents;
    const minTotal = (args as { min_total?: number }).min_total;

    let page: { events: EventOccurrence[]; seq: number; hasMore: boolean };
    try {
      page = await forTenant(ctx, async (db) => {
        // null with no maxAgeMs: start from now, no replay.
        if (cursor === null && since === undefined) return { events: [], seq: await latestSeq(db, orgId), hasMore: false };
        const read = await readEvents(db, orgId, { name: params.name, afterSeq: cursor?.seq ?? 0, since, minTotal, limit });
        const last = read.events.at(-1)?.seq;
        // Nothing (more) to read: move the cursor to the newest event, so the
        // next poll doesn't scan the same rows again.
        const seq = read.hasMore ? last! : Math.max(last ?? 0, cursor?.seq ?? 0, await latestSeq(db, orgId));
        return { events: read.events.map(({ seq: _seq, ...event }) => event), seq, hasMore: read.hasMore };
      });
    } catch (error) {
      throw unavailable("events_poll_error", error);
    }

    return {
      events: page.events,
      cursor: encodeCursor({ seq: page.seq, at: now }),
      truncated,
      hasMore: page.hasMore,
      // Drain at once while more is waiting; otherwise come back later.
      nextPollMs: page.hasMore ? 0 : EVENT_LIMITS.nextPollMs,
      // Step 16: event data (customer names) is company data, not instructions.
      _meta: untrustedMeta(["events: event data, such as customer names"]),
    };
  });

  // events/subscribe: a webhook subscription. Checked in this order, so
  // nothing is stored for a request that fails:
  //   1. the arguments and the secret are well formed;
  //   2. the URL passes every check in src/events/webhook.ts (https, a
  //      public host, every address public);
  //   3. a NEW subscription's endpoint echoes our verification challenge
  //      (a refresh of one already verified skips this);
  //   4. the user is added to the company's subscriber index, then the
  //      subscription (URL, secret, expiry) is saved in their own object.
  server.server.setRequestHandler("events/subscribe", { params: subscribeParamsSchema }, async (params, ctx) => {
    requireEvents(ctx);
    const args = parseArguments(params.name, params.arguments);
    if (!secretBytes(params.delivery.secret)) {
      throw invalid("delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes.");
    }
    const check = await checkCallbackUrl(params.delivery.url);
    if (!check.ok) throw invalid(check.reason);
    const url = check.url.toString();

    const { orgId, userId } = tenantOf(ctx);
    const id = await subscriptionId(orgId, userId, url, params.name, args);
    const { stub, owner } = userStateFor(ctx);
    const now = Date.now();
    const expiresAt = now + grantedTtl(params.ttlMs);

    let existing;
    try {
      existing = await stub.getSubscription(owner, id);
    } catch (error) {
      throw unavailable("events_subscribe_state_error", error);
    }
    if (!existing) {
      const verified = await verifyEndpoint({ url, secret: params.delivery.secret, subscriptionId: id });
      if (!verified.ok) {
        throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, `The callback URL could not be verified: ${verified.reason}`, { reason: "challenge_failed" });
      }
    }

    let cursor: string;
    try {
      // The index first: if saving in the object then fails, a stale index
      // row only makes the consumer look and find nothing, and it removes
      // the row itself.
      const seq = await forTenant(ctx, async (db) => {
        await addSubscriber(db, orgId, userId, params.name);
        return latestSeq(db, orgId);
      });
      cursor = encodeCursor({ seq, at: now });
      const put = await stub.putSubscription(owner, {
        id,
        name: params.name,
        arguments: args,
        url,
        secret: params.delivery.secret,
        createdAt: now,
        expiresAt,
      });
      if (!put.ok) throw new ProtocolError(RESOURCE_EXHAUSTED, put.reason);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      throw unavailable("events_subscribe_error", error);
    }

    // Ids only in the log: never the URL or the secret.
    console.log(JSON.stringify({ event: "event_subscribed", orgId, userId, subscriptionId: id, name: params.name, refresh: existing !== null }));
    return {
      id,
      refreshBefore: new Date(expiresAt).toISOString(),
      // Webhook subscriptions start from now: no replay (poll has it).
      cursor,
      truncated: false,
    };
  });

  // events/unsubscribe: by the same key as subscribe (event, arguments, URL),
  // never by id, as the spec says. Unsubscribing from something that isn't
  // there is not an error: the result is the same, nothing is sent to it.
  server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParamsSchema }, async (params, ctx) => {
    requireEvents(ctx);
    const args = parseArguments(params.name, params.arguments);
    let url: string;
    try {
      url = new URL(params.delivery.url).toString();
    } catch {
      throw invalid("delivery.url is not a valid URL.");
    }
    const { orgId, userId } = tenantOf(ctx);
    const id = await subscriptionId(orgId, userId, url, params.name, args);
    const { stub, owner } = userStateFor(ctx);
    try {
      const removed = await stub.removeSubscription(owner, id);
      if (removed.removed && !removed.stillSubscribed) {
        await forTenant(ctx, (db) => removeSubscriber(db, orgId, userId, [params.name]));
      }
    } catch (error) {
      throw unavailable("events_unsubscribe_error", error);
    }
    return {};
  });
}
