import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CONFIRMATION_TTL_SECONDS } from "../src/tools/confirm";
import { setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool, mcpRequest } from "./mcp-call";
import { addMember } from "./tenancy/fixtures";

// Step 16: destructive and power-granting tools act only after the user has
// confirmed THIS call (src/tools/confirm.ts).
//   - With elicitation: input_required with a form, then a retry carrying the
//     user's typed answer and the sealed requestState.
//   - Without: a first call that returns a sealed confirmation_token, and a
//     second call that sends it back.
// A sealed value is bound to company, user, client, tool, mode and
// arguments, and lasts CONFIRMATION_TTL_SECONDS. Each refusal is tested here,
// and each must leave the data unchanged.

const ELICIT = { elicitation: { form: {} } };
const NO_ELICITATION = {};
const FULL = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 };

// any: raw JSON-RPC results from the wire
type Raw = { result?: any; error?: { code: number; message: string } };

const call = (user: TestUser, name: string, args: Record<string, unknown>, capabilities: Record<string, unknown>, retry: Record<string, unknown> = {}): Promise<Raw> =>
  mcpRequest(user, "tools/call", { name, arguments: args, ...retry }, capabilities);

// The user's answer to the form, as a client sends it back.
const typed = (text: string) => ({ confirm: { action: "accept", content: { confirm_text: text } } });

// Changes one character inside the sealed body, as a client tampering with it would.
function tamper(sealed: string): string {
  const at = 10;
  return sealed.slice(0, at) + (sealed[at] === "A" ? "B" : "A") + sealed.slice(at + 1);
}

const isMember = async (user: TestUser, orgId: string) =>
  (await env.AUTH_DB.prepare("SELECT 1 AS yes FROM member WHERE userId = ? AND organizationId = ?").bind(user.userId, orgId).first()) !== null;

const settingsOf = async (user: TestUser) => (await callTool(user, "get_company_settings", {})).structuredContent.settings;

function expectRefused(raw: Raw, why: RegExp) {
  expect(raw.error, JSON.stringify(raw)).toBeUndefined();
  expect(raw.result.isError).toBe(true);
  expect(raw.result.resultType).not.toBe("input_required");
  expect(raw.result.content[0].text).toMatch(/^Refused: the confirmation/);
  expect(raw.result.content[0].text).toMatch(why);
  expect(raw.result.content[0].text).toMatch(/Nothing was changed/);
}

// One company A with two admins and members to remove, and a company B.
let admin: TestUser;
let secondAdmin: TestUser;
let otherCompanyAdmin: TestUser;
const fresh = () => addMember(`Mo Member ${crypto.randomUUID().slice(0, 6)}`, admin);

beforeAll(async () => {
  admin = await signUpAndGetToken("Ayesha Admin");
  secondAdmin = await addMember("Sami Second-Admin", admin);
  await setRole(secondAdmin, "admin");
  otherCompanyAdmin = await signUpAndGetToken("Bilal Other-Company");
  expect((await callTool(admin, "update_company_settings", FULL)).isError).not.toBe(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("with elicitation", () => {
  it("asks first with a form that says exactly what will happen, and changes nothing", async () => {
    const target = await fresh();
    const raw = await call(admin, "remove_member", { email: target.email }, ELICIT);

    expect(raw.result.resultType).toBe("input_required");
    expect(raw.result.requestState).toMatch(/^v1\./);
    const request = raw.result.inputRequests.confirm;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode ?? "form").toBe("form");
    expect(request.params.message).toContain(`Remove ${target.email.toLowerCase()} from this company`);
    expect(request.params.message).toContain(`type the email address ${target.email.toLowerCase()}`);
    expect(await isMember(target, admin.orgId)).toBe(true);
  });

  it("asks only for typed text: never a password, token, key or payment detail", async () => {
    const asks: [string, Record<string, unknown>][] = [
      ["remove_member", { email: (await fresh()).email }],
      ["update_company_settings", { sales_threshold: 1234 }],
      ["update_company_playbook", { monthly_revenue_target: 100, sign_off_steps: ["Check"] }],
      ["invite_member", { email: `new-admin-${crypto.randomUUID().slice(0, 6)}@example.com`, role: "admin" }],
    ];
    for (const [name, args] of asks) {
      const { params } = (await call(admin, name, args, ELICIT)).result.inputRequests.confirm;
      expect(Object.keys(params.requestedSchema.properties), name).toEqual(["confirm_text"]);
      expect(params.requestedSchema.properties.confirm_text.type, name).toBe("string");
      expect(params.requestedSchema.properties.confirm_text.format, name).toBeUndefined();
      expect(params.message, name).not.toMatch(/password|api key|secret|card number|credit card|cvv|bank/i);
    }
  });

  it("acts once the user types the email and the client sends back the sealed state", async () => {
    const target = await fresh();
    const first = await call(admin, "remove_member", { email: target.email }, ELICIT);
    const done = await call(admin, "remove_member", { email: target.email }, ELICIT, {
      requestState: first.result.requestState,
      inputResponses: typed(target.email.toUpperCase()),
    });

    expect(done.result.isError).not.toBe(true);
    expect(done.result.structuredContent).toMatchObject({ removed: true });
    expect(await isMember(target, admin.orgId)).toBe(false);
  });

  it("asks again, and changes nothing, when the typed text doesn't match", async () => {
    const target = await fresh();
    const first = await call(admin, "remove_member", { email: target.email }, ELICIT);
    const again = await call(admin, "remove_member", { email: target.email }, ELICIT, {
      requestState: first.result.requestState,
      inputResponses: typed("someone-else@example.com"),
    });

    expect(again.result.resultType).toBe("input_required");
    expect(again.result.inputRequests.confirm.params.message).toMatch(/didn't match/);
    expect(await isMember(target, admin.orgId)).toBe(true);
  });

  it("does nothing when the user declines", async () => {
    const target = await fresh();
    const first = await call(admin, "remove_member", { email: target.email }, ELICIT);
    const declined = await call(admin, "remove_member", { email: target.email }, ELICIT, {
      requestState: first.result.requestState,
      inputResponses: { confirm: { action: "decline" } },
    });

    expect(declined.result.isError).toBe(true);
    expect(declined.result.content[0].text).toMatch(/did not confirm/);
    expect(await isMember(target, admin.orgId)).toBe(true);
  });

  describe("refuses a retry whose state is", () => {
    it("missing (an answer with no requestState)", async () => {
      const target = await fresh();
      const raw = await call(admin, "remove_member", { email: target.email }, ELICIT, { inputResponses: typed(target.email) });
      expectRefused(raw, /without the requestState/);
      expect(await isMember(target, admin.orgId)).toBe(true);
    });

    it("changed by the client", async () => {
      const target = await fresh();
      const first = await call(admin, "remove_member", { email: target.email }, ELICIT);
      const raw = await call(admin, "remove_member", { email: target.email }, ELICIT, {
        requestState: tamper(first.result.requestState),
        inputResponses: typed(target.email),
      });
      expectRefused(raw, /changed after this server made it/);
      expect(await isMember(target, admin.orgId)).toBe(true);
    });

    it("sent with other arguments (another person to remove)", async () => {
      const asked = await fresh();
      const other = await fresh();
      const first = await call(admin, "remove_member", { email: asked.email }, ELICIT);
      const raw = await call(admin, "remove_member", { email: other.email }, ELICIT, {
        requestState: first.result.requestState,
        inputResponses: typed(other.email),
      });
      expectRefused(raw, /made for a different call/);
      expect(await isMember(other, admin.orgId)).toBe(true);
    });

    it("expired", async () => {
      const target = await fresh();
      const first = await call(admin, "remove_member", { email: target.email }, ELICIT);
      const later = Date.now() + (CONFIRMATION_TTL_SECONDS + 60) * 1000;
      vi.spyOn(Date, "now").mockReturnValue(later);
      const raw = await call(admin, "remove_member", { email: target.email }, ELICIT, {
        requestState: first.result.requestState,
        inputResponses: typed(target.email),
      });
      vi.restoreAllMocks();
      expectRefused(raw, /expired/);
      expect(await isMember(target, admin.orgId)).toBe(true);
    });

    it("from another user of the same company (a second admin replaying it)", async () => {
      const target = await fresh();
      const first = await call(admin, "remove_member", { email: target.email }, ELICIT);
      const raw = await call(secondAdmin, "remove_member", { email: target.email }, ELICIT, {
        requestState: first.result.requestState,
        inputResponses: typed(target.email),
      });
      expectRefused(raw, /made for a different call/);
      expect(await isMember(target, admin.orgId)).toBe(true);
    });

    it("from a user of another company (replaying it with the same arguments)", async () => {
      const first = await call(admin, "update_company_settings", FULL, ELICIT);
      const raw = await call(otherCompanyAdmin, "update_company_settings", FULL, ELICIT, {
        requestState: first.result.requestState,
        inputResponses: typed("UPDATE"),
      });
      expectRefused(raw, /made for a different call/);
      expect((await callTool(otherCompanyAdmin, "get_company_settings", {})).structuredContent.settings).toBeNull();
    });
  });
});

describe("without elicitation: two calls", () => {
  it("returns a summary and a sealed token first, and changes nothing", async () => {
    const before = await settingsOf(admin);
    const first = await call(admin, "update_company_settings", { sales_threshold: 2500 }, NO_ELICITATION);

    expect(first.result.resultType).not.toBe("input_required");
    expect(first.result.isError).toBe(true);
    const { structuredContent: sc } = first.result;
    expect(sc.confirmation_required).toBe(true);
    expect(sc.summary).toContain(`large-sale threshold: ${before.sales_threshold} -> 2500`);
    expect(sc.confirmation_token).toMatch(/^v1\./);
    expect(sc.expires_in_seconds).toBe(CONFIRMATION_TTL_SECONDS);
    expect(first.result.content[0].text).toContain(sc.confirmation_token);
    expect(await settingsOf(admin)).toEqual(before);
  });

  it("acts on the second call, when the token comes back", async () => {
    const first = await call(admin, "update_company_settings", { sales_threshold: 2600 }, NO_ELICITATION);
    const done = await call(admin, "update_company_settings", { sales_threshold: 2600, confirmation_token: first.result.structuredContent.confirmation_token }, NO_ELICITATION);

    expect(done.result.isError).not.toBe(true);
    expect(done.result.structuredContent.settings.sales_threshold).toBe(2600);
  });

  describe("refuses a token that is", () => {
    const tokenFor = async (user: TestUser, args: Record<string, unknown>) =>
      (await call(user, "update_company_settings", args, NO_ELICITATION)).result.structuredContent.confirmation_token as string;

    it("changed by the client", async () => {
      const before = await settingsOf(admin);
      const token = await tokenFor(admin, { sales_threshold: 3100 });
      const raw = await call(admin, "update_company_settings", { sales_threshold: 3100, confirmation_token: tamper(token) }, NO_ELICITATION);
      expectRefused(raw, /changed after this server made it/);
      expect(await settingsOf(admin)).toEqual(before);
    });

    it("sent with other arguments", async () => {
      const before = await settingsOf(admin);
      const token = await tokenFor(admin, { sales_threshold: 3200 });
      const raw = await call(admin, "update_company_settings", { sales_threshold: 9_999_999, confirmation_token: token }, NO_ELICITATION);
      expectRefused(raw, /made for a different call/);
      expect(await settingsOf(admin)).toEqual(before);
    });

    it("expired", async () => {
      const before = await settingsOf(admin);
      const token = await tokenFor(admin, { sales_threshold: 3300 });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + (CONFIRMATION_TTL_SECONDS + 60) * 1000);
      const raw = await call(admin, "update_company_settings", { sales_threshold: 3300, confirmation_token: token }, NO_ELICITATION);
      vi.restoreAllMocks();
      expectRefused(raw, /expired/);
      expect(await settingsOf(admin)).toEqual(before);
    });

    it("from another user of the same company", async () => {
      const before = await settingsOf(admin);
      const token = await tokenFor(admin, { sales_threshold: 3400 });
      const raw = await call(secondAdmin, "update_company_settings", { sales_threshold: 3400, confirmation_token: token }, NO_ELICITATION);
      expectRefused(raw, /made for a different call/);
      expect(await settingsOf(admin)).toEqual(before);
    });

    it("from a user of another company (replaying it with the same arguments)", async () => {
      const token = await tokenFor(admin, FULL);
      const raw = await call(otherCompanyAdmin, "update_company_settings", { ...FULL, confirmation_token: token }, NO_ELICITATION);
      expectRefused(raw, /made for a different call/);
      expect((await callTool(otherCompanyAdmin, "get_company_settings", {})).structuredContent.settings).toBeNull();
    });

    it("a requestState from the form, sent back as a token", async () => {
      const before = await settingsOf(admin);
      const state = (await call(admin, "update_company_settings", { sales_threshold: 3500 }, ELICIT)).result.requestState;
      const raw = await call(admin, "update_company_settings", { sales_threshold: 3500, confirmation_token: state }, NO_ELICITATION);
      expectRefused(raw, /made for a different call/);
      expect(await settingsOf(admin)).toEqual(before);
    });
  });
});

describe("which calls ask", () => {
  it("inviting a member needs no confirmation; inviting an admin does", async () => {
    const asMember = await call(admin, "invite_member", { email: `plain-${crypto.randomUUID().slice(0, 6)}@example.com` }, NO_ELICITATION);
    expect(asMember.result.isError).not.toBe(true);
    expect(asMember.result.structuredContent.role).toBe("member");

    const asAdmin = await call(admin, "invite_member", { email: `boss-${crypto.randomUUID().slice(0, 6)}@example.com`, role: "admin" }, NO_ELICITATION);
    expect(asAdmin.result.structuredContent.confirmation_required).toBe(true);
    expect(asAdmin.result.structuredContent.summary).toMatch(/as an ADMIN of this company/);
  });

  it("a member's call is refused for the role before any confirmation is offered", async () => {
    const member = await fresh();
    const raw = await call(member, "update_company_settings", { sales_threshold: 1 }, ELICIT);
    expect(raw.result.resultType).not.toBe("input_required");
    expect(raw.result.content[0].text).toMatch(/only company admins/);
  });
});
