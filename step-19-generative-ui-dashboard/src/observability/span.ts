// A namespace import, not { tracing }: a runtime without the export (an
// older local one) then gives undefined here instead of failing to load the
// whole Worker.
import * as workers from "cloudflare:workers";

const tracing = (workers as { tracing?: typeof workers.tracing }).tracing;

// Step 17: custom spans, so a trace in Workers Observability shows where a
// tool call spent its time: the Neon connection, a queue send, a Workflow
// call. One helper, so every span is made the same way and none carries
// data it shouldn't.
//
// What a span may carry (its attributes): ids, names of our own resources,
// counts and outcomes. Never arguments, rows, emails, tokens or connection
// strings: traces are kept for seven days and shown to anyone who can open
// the Cloudflare dashboard (OBSERVABILITY.md).
//
// With tracing off (local dev, the tests, a request that was not sampled)
// enterSpan still runs the work and records nothing, so the code path is
// the same everywhere.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

export async function inSpan<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  // The runtime always has tracing; this guard keeps a runtime without it
  // (an older one, a mock) working rather than failing every call.
  if (typeof tracing?.enterSpan !== "function") return work();
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const result = await work();
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      // The error's name only: its message can hold a host name or a value.
      span.setAttribute("error.type", error instanceof Error ? error.name : typeof error);
      span.setStatus({ code: "error" });
      throw error;
    }
  });
}

// The id that ties a log line to its trace in the dashboard. Workers Logs
// attaches it by itself; it is also in our own lines so a line read with
// `npx cf observability tail` leads to the trace. Undefined outside a request.
export function traceIdNow(): string | undefined {
  try {
    const id = tracing?.getActiveSpan?.()?.spanContext().traceId;
    return id && !/^0+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
