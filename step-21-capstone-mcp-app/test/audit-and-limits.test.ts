import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { outcomeOf } from "../src/audit/audit";
import { errorForLog, redactSecrets } from "../src/db/log-error";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool, mcpHttp, mcpRequest } from "./mcp-call";
import { withOwnerDb } from "./owner-db";
import { addMember } from "./tenancy/fixtures";

// Step 16, prompt 6: the audit log of tool calls, the per-user read limit,
// and no secret in logs, errors or tool results.

const MINUTE = 60_000;
const READ_LIMIT = Number(env.READ_LIMIT_PER_MINUTE);

let admin: TestUser;
let member: TestUser;

const stateOf = (u: TestUser) => env.USER_STATE.getByName(`org:${u.orgId}:user:${u.userId}`);
const setReads = (u: TestUser, times: number[]) =>
  runInDurableObject(stateOf(u), (_instance, state) => state.storage.kv.put("reads", times));

type AuditRow = { user_id: string; client_id: string; tool: string; outcome: string; duration_ms: number; request_id: string };
const auditOf = (u: TestUser, tool: string) =>
  withOwnerDb(
    async (db) =>
      (
        await db.query<AuditRow>(
          "select user_id, client_id, tool, outcome, duration_ms, request_id from audit_log where org_id = $1 and user_id = $2 and tool = $3 order by id",
          [u.orgId, u.userId, tool],
        )
      ).rows,
  );

beforeAll(async () => {
  admin = await signUpAndGetToken("Aliya Audit");
  member = await addMember("Moin Member", admin);
  await callTool(admin, "list_my_companies", {}); // each user's object gets its owner
  await callTool(member, "list_my_companies", {});
});

beforeEach(async () => {
  await setReads(admin, []);
  await setReads(member, []);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the audit log", () => {
  it("records each tool call: who, which tool, when and how it ended", async () => {
    await callTool(admin, "get_company_settings", {});
    const [row] = await auditOf(admin, "get_company_settings");
    expect(row).toMatchObject({ user_id: admin.userId, tool: "get_company_settings", outcome: "ok" });
    expect(row!.client_id).not.toBe("");
    expect(row!.request_id).not.toBe("");
    expect(row!.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("records refusals and confirmations by their outcome", async () => {
    await callTool(member, "update_company_settings", { po_reminder_days: 1 }); // staff: 403
    expect((await auditOf(member, "update_company_settings")).map((r) => r.outcome)).toEqual(["refused"]);

    // The first of the two calls asks for confirmation; callTool then confirms.
    await callTool(admin, "update_company_settings", { currency: "PKR", default_lead_time_days: 7, po_reminder_days: 3 });
    expect((await auditOf(admin, "update_company_settings")).map((r) => r.outcome)).toEqual(["confirmation_asked", "ok"]);
  });

  it("never holds arguments, results, names or emails: only ids and one word", async () => {
    await callTool(admin, "invite_member", { email: "private.person@example.com" });
    const rows = await withOwnerDb(async (db) => (await db.query("select * from audit_log where org_id = $1", [admin.orgId])).rows);
    const text = JSON.stringify(rows);
    expect(text).not.toContain("private.person@example.com");
    expect(text).not.toContain(admin.email);
    expect(text).not.toContain("Aliya");
    expect(Object.keys(rows[0]!).sort()).toEqual(["at", "client_id", "duration_ms", "id", "org_id", "outcome", "request_id", "tool", "user_id"]);
  });

  it("names the outcome from the result's shape only", () => {
    expect(outcomeOf({ content: [{ type: "text", text: "fine" }] })).toBe("ok");
    expect(outcomeOf({ resultType: "input_required" })).toBe("confirmation_asked");
    expect(outcomeOf({ isError: true, structuredContent: { confirmation_required: true } })).toBe("confirmation_asked");
    expect(outcomeOf({ isError: true, content: [{ type: "text", text: "429 Too Many Requests: ..." }] })).toBe("rate_limited");
    expect(outcomeOf({ isError: true, content: [{ type: "text", text: "403 Forbidden: ..." }] })).toBe("refused");
    expect(outcomeOf({ isError: true, content: [{ type: "text", text: "Refused: the confirmation ..." }] })).toBe("refused");
    expect(outcomeOf({ isError: true, content: [{ type: "text", text: "The database could not be reached." }] })).toBe("error");
  });
});

describe("the per-user read limit", () => {
  it("refuses a read tool once the user's minute is full, without running it, and audits it", async () => {
    await setReads(admin, Array.from({ length: READ_LIMIT }, () => Date.now() - 1000));
    const result = await callTool(admin, "list_my_companies", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^429 Too Many Requests: this user has made \d+ reads/);
    expect((await auditOf(admin, "list_my_companies")).at(-1)?.outcome).toBe("rate_limited");
  });

  it("limits each user on their own", async () => {
    await setReads(admin, Array.from({ length: READ_LIMIT }, () => Date.now() - 1000));
    expect((await callTool(member, "list_my_companies", {})).isError).not.toBe(true);
  });

  it("forgets reads older than a minute", async () => {
    await setReads(admin, Array.from({ length: READ_LIMIT }, () => Date.now() - MINUTE - 1000));
    expect((await callTool(admin, "list_my_companies", {})).isError).not.toBe(true);
  });

  it("covers the other /mcp methods too: 429 with Retry-After", async () => {
    await setReads(admin, Array.from({ length: READ_LIMIT }, () => Date.now() - 1000));
    const response = await mcpHttp(admin.token, "tools/list", {});
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("doesn't count write tools as reads", async () => {
    await setReads(admin, Array.from({ length: READ_LIMIT }, () => Date.now() - 1000));
    const updated = await callTool(admin, "update_company_settings", { po_reminder_days: 4 });
    expect(updated.isError).not.toBe(true);
  });
});

describe("no secret in logs, errors or tool results", () => {
  it("cuts passwords, tokens, JWTs and webhook secrets out of error messages", () => {
    const jwt = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
    const message = [
      "connect failed: postgresql://stockroom_app:p4ssw0rd@ep-x.neon.tech/db",
      "GET https://hooks.example.com/in?token=abc123&x=1",
      `Authorization: Bearer ${jwt}`,
      "secret whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
    ].join(" | ");
    const cleaned = redactSecrets(message);
    for (const secret of ["p4ssw0rd", "abc123", jwt, "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"]) expect(cleaned).not.toContain(secret);
    expect(errorForLog(new Error(message)).message).toBe(cleaned);
  });

  it("never writes a token, a secret or an email to the logs, or a secret to a tool result", async () => {
    const lines: string[] = [];
    for (const method of ["log", "warn", "error", "info"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
    const results = [
      await callTool(admin, "list_company_members", {}),
      await callTool(admin, "update_company_settings", { po_reminder_days: 5 }),
      await callTool(member, "remove_member", { email: admin.email }), // refused
      await mcpRequest(admin, "tools/call", { name: "remove_member", arguments: { email: member.email } }, { elicitation: { form: {} } }),
      await callTool(admin, "remove_member", { email: "nobody-here@example.com" }), // an error
    ];
    vi.restoreAllMocks();

    const logs = lines.join("\n");
    const secrets = [admin.token, member.token, env.BETTER_AUTH_SECRET, env.CONFIRMATION_HMAC_KEY];
    for (const secret of secrets) expect(logs).not.toContain(secret);
    expect(logs).not.toContain(admin.email);
    expect(logs).not.toContain(member.email);
    const answers = JSON.stringify(results);
    for (const secret of secrets) expect(answers).not.toContain(secret);
  });
});
