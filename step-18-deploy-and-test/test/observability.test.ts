import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inSpan, traceIdNow } from "../src/observability/span";
import { errorTypeFor } from "../src/observability/tool-log";
import { forbidden, stateError, storageError, toolError } from "../src/tools/errors";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { addMember, tool } from "./tenancy/fixtures";

// Step 17: the per-call log line (event "tool_call") and the span helper.
//
// Over MCP, as a real client calls: every tool call writes exactly one
// tool_call line with who, which tool, how long and how it ended, and no
// line from the call holds the token, the user's email or the arguments.

type Line = Record<string, unknown>;
let lines: string[] = [];
// The lines written to console.error only, to check which stream a line used.
let errorLines: string[] = [];

function toolCallLines(): Line[] {
  return lines
    .filter((text) => text.includes('"event":"tool_call"'))
    .map((text) => JSON.parse(text) as Line);
}

let admin: TestUser;
let member: TestUser;

beforeAll(async () => {
  admin = await signUpAndGetToken("Olivia Obs-Admin");
  member = await addMember("Omar Obs-Member", admin);
});

beforeEach(() => {
  lines = [];
  errorLines = [];
  // Keep every line the Worker writes during the call, from both streams.
  // Recorded here rather than read back from the spy: the spy's own call
  // list isn't reliable across the Worker's console in this test pool.
  const keep = (stream: "log" | "error") => (...args: unknown[]) => {
    const text = args.map(String).join(" ");
    lines.push(text);
    if (stream === "error") errorLines.push(text);
  };
  vi.spyOn(console, "log").mockImplementation(keep("log"));
  vi.spyOn(console, "error").mockImplementation(keep("error"));
});

afterEach(() => vi.restoreAllMocks());

describe("one tool_call line per call, over MCP", () => {
  it("logs a successful call with tool, user, duration and result", async () => {
    const result = await tool(admin, "get_company_settings", {});
    expect(result.isError, JSON.stringify(result)).not.toBe(true);

    const logged = toolCallLines();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      event: "tool_call",
      tool: "get_company_settings",
      orgId: admin.orgId,
      userId: admin.userId,
      role: "admin",
      tier: "shared",
      result: "ok",
      errorType: null,
    });
    expect(logged[0]!.durationMs).toEqual(expect.any(Number));
    expect(logged[0]!.requestId).toEqual(expect.any(String));
    // The same request id as the call's mcp_request line, so one leads to the other.
    const request = lines.find((text) => text.includes('"event":"mcp_request"'));
    expect(request).toContain(`"requestId":"${String(logged[0]!.requestId)}"`);
  });

  it("logs a refused call with its error type, on the error stream", async () => {
    const result = await tool(member, "list_company_members", {});
    expect(result.isError).toBe(true);

    const logged = toolCallLines();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ tool: "list_company_members", userId: member.userId, role: "member", result: "refused", errorType: "forbidden" });
    expect(errorLines.some((text) => text.includes('"event":"tool_call"'))).toBe(true);
  });

  it("holds no token, email or argument in any line the call writes", async () => {
    const marker = "Obs-Marker-7f3a widget for Olivia";
    await tool(admin, "find_products", { looking_for: marker });

    expect(toolCallLines()).toHaveLength(1);
    const all = lines.join("\n");
    expect(all).not.toContain(admin.token);
    expect(all).not.toContain(admin.email);
    expect(all).not.toContain("Obs-Marker-7f3a");
    expect(all).not.toMatch(/postgres(ql)?:\/\//);
  });

  it("a call that fails the input schema never reaches the tool, so has no tool_call line", async () => {
    const result = await tool(admin, "find_products", { looking_for: "" });
    expect(result.isError).toBe(true);
    expect(toolCallLines()).toHaveLength(0);
  });
});

describe("the error type of a failed call", () => {
  it("comes from the helper that made the result, not its wording", () => {
    expect(errorTypeFor("error", storageError("t", new Error("x")), undefined)).toBe("storage");
    expect(errorTypeFor("error", stateError("t", new Error("x")), undefined)).toBe("state");
    expect(errorTypeFor("refused", forbidden("do this"), undefined)).toBe("forbidden");
    expect(errorTypeFor("error", toolError("No such order."), undefined)).toBe("tool_error");
  });

  it("is the class name of a thrown error, and null for a call that worked", () => {
    expect(errorTypeFor("error", undefined, new TypeError("boom"))).toBe("TypeError");
    expect(errorTypeFor("rate_limited", toolError("429 Too many calls."), undefined)).toBe("rate_limited");
    expect(errorTypeFor("ok", { content: [] }, undefined)).toBeNull();
    expect(errorTypeFor("confirmation_asked", { isError: true }, undefined)).toBeNull();
  });
});

describe("inSpan", () => {
  it("returns the work's result, and passes its error on unchanged", async () => {
    await expect(inSpan("test ok", { n: 1 }, async () => 42)).resolves.toBe(42);
    const error = new RangeError("planned");
    await expect(inSpan("test fail", {}, async () => Promise.reject(error))).rejects.toBe(error);
  });

  it("gives a trace id or nothing, never a zero id", () => {
    const id = traceIdNow();
    if (id !== undefined) expect(id).not.toMatch(/^0+$/);
  });
});
