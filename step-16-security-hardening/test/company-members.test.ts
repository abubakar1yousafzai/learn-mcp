import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BASE,
  markEmailVerified,
  MCP_URL,
  setRole,
  signedInBrowser,
  signInAndGetToken,
  signUpAndGetToken,
  type TestUser,
} from "./auth-helpers";
import { callTool } from "./mcp-call";

// A company's life (book lesson 18.14): list_my_companies, invite_member,
// accepting on /accept-invitation, and remove_member. Alice is the admin of
// her company; Bob is invited into it; Carol is someone else.

// One tools/list call, for checking access without running a tool.
async function listToolsStatus(user: TestUser): Promise<number> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "members-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  await response.text();
  return response.status;
}

const invitationIdOf = (url: string) => new URL(url).searchParams.get("id")!;

let alice: TestUser; // admin of her own company
let bob: TestUser; // invited into Alice's company
let carol: TestUser; // not invited

beforeAll(async () => {
  alice = await signUpAndGetToken("Alice Admin");
  bob = await signUpAndGetToken("Bob Invitee");
  carol = await signUpAndGetToken("Carol Other");
});

describe("list_my_companies", () => {
  it("lists the user's company, marks it as this connection, and explains how to switch", async () => {
    const result = await callTool(alice, "list_my_companies", {});
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.companies).toEqual([{ name: "Alice Admin's company", role: "admin", current: true }]);
    expect(result.structuredContent.how_to_switch).toMatch(/connect again/);
  });
});

describe("invite_member", () => {
  it("is refused with 403 for a member", async () => {
    const member = await signUpAndGetToken("Mel Member");
    await setRole(member, "member");
    const result = await callTool(member, "invite_member", { email: "someone@example.com" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins can invite people/);
  });

  it("returns a link for the admin to send, and the same one if asked again", async () => {
    const first = await callTool(alice, "invite_member", { email: bob.email.toUpperCase() });
    expect(first.isError, JSON.stringify(first)).not.toBe(true);
    expect(first.structuredContent).toMatchObject({ email: bob.email, role: "member", already_invited: false });
    expect(first.structuredContent.invitation_url).toMatch(new RegExp(`^${BASE}/accept-invitation\\?id=`));
    expect(first.content[0].text).toMatch(/No email is sent/);

    const again = await callTool(alice, "invite_member", { email: bob.email });
    expect(again.structuredContent).toMatchObject({ already_invited: true, invitation_url: first.structuredContent.invitation_url });

    const otherRole = await callTool(alice, "invite_member", { email: bob.email, role: "admin" });
    expect(otherRole.isError).toBe(true);
    expect(otherRole.content[0].text).toMatch(/already has a pending invitation as member/);
  });

  it("won't invite someone who is already a member", async () => {
    const result = await callTool(alice, "invite_member", { email: alice.email });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/already a member/);
  });
});

describe("accepting on /accept-invitation", () => {
  let invitationId: string;
  beforeAll(async () => {
    const invited = await callTool(alice, "invite_member", { email: bob.email });
    invitationId = invitationIdOf(invited.structuredContent.invitation_url);
  });

  it("serves the page", async () => {
    const response = await exports.default.fetch(`${BASE}/accept-invitation?id=${invitationId}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Join a company on Stockroom");
  });

  it("refuses the invited person while their email isn't verified", async () => {
    const browser = await signedInBrowser(bob);
    const response = await browser.postJson("/api/auth/organization/accept-invitation", { invitationId });
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).toMatch(/EMAIL_VERIFICATION_REQUIRED/);
  });

  it("refuses anyone else, even with a verified email and the link", async () => {
    await markEmailVerified(carol);
    const browser = await signedInBrowser(carol);
    const response = await browser.postJson("/api/auth/organization/accept-invitation", { invitationId });
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).toMatch(/NOT_THE_RECIPIENT/);
  });

  it("lets the invited person in once their email is verified, as a member", async () => {
    await markEmailVerified(bob);
    const browser = await signedInBrowser(bob);
    const response = await browser.postJson("/api/auth/organization/accept-invitation", { invitationId });
    expect(response.status, await response.clone().text()).toBe(200);

    const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
      .bind(bob.userId, alice.orgId)
      .first<{ role: string }>();
    expect(row?.role).toBe("member");
  });
});

describe("working in the new company, and being removed from it", () => {
  let bobAtAlice: TestUser;
  beforeAll(async () => {
    // Bob is now in two companies: his own and Alice's. He connects again
    // and picks Alice's, as /select-company lets him.
    bobAtAlice = await signInAndGetToken(bob, alice.orgId);
  });

  it("list_my_companies shows both, with Alice's as this connection", async () => {
    const result = await callTool(bobAtAlice, "list_my_companies", {});
    expect(result.structuredContent.companies).toEqual([
      { name: "Bob Invitee's company", role: "admin", current: false },
      { name: "Alice Admin's company", role: "member", current: true },
    ]);
    expect(result.content[0].text).toMatch(/connect again/);
  });

  it("as a member there, Bob can't use the admin tools", async () => {
    for (const [name, args, action] of [
      ["update_company_settings", { currency: "USD" }, "change company settings"],
      ["update_company_playbook", { monthly_revenue_target: 1, sign_off_steps: ["Check"] }, "change the company playbook"],
      ["invite_member", { email: "x@example.com" }, "invite people"],
      ["remove_member", { email: alice.email }, "remove people"],
      ["list_company_members", {}, "list company members"],
      ["bulk_import_orders", { csv: "customer_id,product_id,quantity,order_date\n1,1,1," }, "import orders in bulk"],
      ["approve_report", { run_id: "00000000-0000-4000-8000-000000000000" }, "approve sales reports"],
    ] as const) {
      const result = await callTool(bobAtAlice, name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text).toMatch(new RegExp(`^403 Forbidden: only company admins can ${action}`));
    }
  });

  it("an admin can't remove themselves, and gets one answer for unknown and non-member emails", async () => {
    const self = await callTool(alice, "remove_member", { email: alice.email });
    expect(self.isError).toBe(true);
    expect(self.content[0].text).toMatch(/can't remove yourself/);

    const unknown = await callTool(alice, "remove_member", { email: "nobody-here@example.com" });
    const notMember = await callTool(alice, "remove_member", { email: carol.email });
    expect(unknown.content[0].text.replace("nobody-here@example.com", "X")).toBe(notMember.content[0].text.replace(carol.email, "X"));
  });

  it("removing Bob ends his access to Alice's company on his next call, and only there", async () => {
    expect(await listToolsStatus(bobAtAlice)).toBe(200);

    const removed = await callTool(alice, "remove_member", { email: bob.email });
    expect(removed.isError, JSON.stringify(removed)).not.toBe(true);
    expect(removed.structuredContent).toEqual({ email: bob.email, removed: true, rejoins_through_sso: false });

    // Same, unexpired token: refused at once.
    expect(await listToolsStatus(bobAtAlice)).toBe(403);
    // His refresh tokens and consent for Alice's company are gone.
    for (const table of ["oauthRefreshToken", "oauthConsent"]) {
      const row = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "${table}" WHERE userId = ? AND referenceId = ?`)
        .bind(bob.userId, alice.orgId)
        .first<{ n: number }>();
      expect(row?.n, table).toBe(0);
    }
    // His own company still works.
    expect(await listToolsStatus(bob)).toBe(200);

    // Removing him again changes nothing.
    const again = await callTool(alice, "remove_member", { email: bob.email });
    expect(again.content[0].text).toMatch(/is not a member of this company/);
  });
});
