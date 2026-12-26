import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { getAuth } from "../auth/auth";
import { errorForLog } from "../db/log-error";
import { storedRoleFor, tenantOf, toRole } from "../tenant/context";
import { forbidden, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";
import { confirm, confirmationTokenField } from "./confirm";

// Invites someone into the caller's company. Better Auth's own
// /organization/invite-member endpoint wants a signed-in browser session, not
// the connector's OAuth token, so this writes the same invitation row through
// Better Auth's database adapter, for the company in the tenant context, and
// checks the manager role itself.
//
// The server sends no email. The tool returns a link for the manager to send
// themselves; the invitee opens it, signs in, and accepts on /accept-invitation,
// where Better Auth accepts only for a signed-in user whose VERIFIED email is
// the invited one. With no email service, an email is verified only when the
// company's identity provider vouched for it (SSO, NOTES.md "Extras chosen").
//
// Roles: the tool speaks Stockroom's roles (staff, manager); Better Auth
// stores them as member and admin (storedRoleFor in src/tenant/context.ts).

// The same lifetime Better Auth gives its own invitations.
const INVITATION_LIFETIME_MS = 48 * 60 * 60 * 1000;

const inputSchema = z.object({
  email: z
    .email({ error: "email must be the person's email address, like ana@example.com." })
    .max(254, { error: "email is too long." })
    .describe("The email address of the person to invite. They must sign in with this exact address to accept."),
  role: z
    .enum(["staff", "manager"], { error: 'role must be "staff" or "manager".' })
    .default("staff")
    .describe('Their role once they join: "staff" (default) or "manager". Only make someone a manager if the user says so.'),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  email: z.string(),
  role: z.enum(["staff", "manager"]),
  invitation_url: z.string().describe("The link to send the person. It works only for them, signed in with this email."),
  expires_at: z.string().describe("When the invitation stops working, ISO 8601 in UTC."),
  already_invited: z.boolean().describe("True when a pending invitation for this email already existed; it is returned unchanged."),
});

type InvitationRow = { id: string; role: string | null; status: string; expiresAt: Date };

export function registerInviteMember(server: McpServer): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a person",
      description:
        "Invite a person into the signed-in user's company by email, as staff (default) or manager. Returns a link " +
        "to give them; no email is sent, so tell the user to send the link themselves. The person accepts by opening " +
        "the link and signing in with that email address, which must be verified (their company sign-in vouches for " +
        "it). Only managers may use this; for staff it returns a permission error, so do not retry it. Inviting a manager needs the user's " +
        "confirmation: their app asks them to type the email, or, if it can't, the first call returns a summary and a " +
        "confirmation_token to send back after they say yes.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // Adds a pending invitation and changes nothing else; asking again for
      // the same email returns the same invitation.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email: rawEmail, role, confirmation_token }, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "invite_member");
      if (limited) return limited;

      const { orgId, userId, role: callerRole } = tenantOf(ctx);
      if (callerRole !== "manager") return forbidden("invite people");
      const storedRole = storedRoleFor(role);

      // Better Auth compares invitation emails in lower case.
      const email = rawEmail.toLowerCase();
      const auth = getAuth();
      let invitation: InvitationRow | undefined;
      let alreadyInvited = false;
      let db: Awaited<typeof auth.$context>["adapter"];
      try {
        db = (await auth.$context).adapter;

        const existingUser = await db.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: email }] });
        if (existingUser) {
          const member = await db.findOne({
            model: "member",
            where: [
              { field: "organizationId", value: orgId },
              { field: "userId", value: existingUser.id },
            ],
          });
          if (member) return toolError(`${email} is already a member of this company. Nothing to do.`);
        }

        const pending = await db.findMany<InvitationRow>({
          model: "invitation",
          where: [
            { field: "organizationId", value: orgId },
            { field: "email", value: email },
            { field: "status", value: "pending" },
          ],
        });
        const live = pending.find((row) => new Date(row.expiresAt) > new Date());
        if (live) {
          if (live.role !== storedRole) {
            return toolError(
              `${email} already has a pending invitation as ${toRole(live.role ?? "member")}. Ask the user whether to keep it; ` +
                "a second invitation with a different role is not created.",
            );
          }
          invitation = live;
          alreadyInvited = true;
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_storage_error", tool: "invite_member", error: errorForLog(error) }));
        return toolError("The invitation could not be saved just now. Try once more; if it fails again, tell the user.");
      }

      if (!invitation) {
        // A new manager gets every manager power once they accept, so the user
        // confirms by typing the email (src/tools/confirm.ts). A staff
        // invitation adds no power over others and needs no confirmation.
        if (role === "manager") {
          const outcome = await confirm(
            ctx,
            {
              tool: "invite_member",
              args: { email, role },
              summary:
                `Invite ${email} as a MANAGER of this company. Once they accept, they can approve and cancel purchase ` +
                "orders, change products, suppliers and settings, and invite or remove people.",
              phrase: email,
              phraseLabel: "the email address",
            },
            confirmation_token,
          );
          if (!outcome.confirmed) return outcome.result;
        }
        try {
          invitation = await db.create<Record<string, unknown>, InvitationRow>({
            model: "invitation",
            data: {
              organizationId: orgId,
              email,
              role: storedRole,
              status: "pending",
              expiresAt: new Date(Date.now() + INVITATION_LIFETIME_MS),
              createdAt: new Date(),
              inviterId: userId,
            },
          });
        } catch (error) {
          console.error(JSON.stringify({ event: "tool_storage_error", tool: "invite_member", error: errorForLog(error) }));
          return toolError("The invitation could not be saved just now. Try once more; if it fails again, tell the user.");
        }
      }

      const invitationUrl = `${auth.options.baseURL}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;
      const expiresAt = new Date(invitation.expiresAt).toISOString();
      return {
        content: [
          {
            type: "text",
            text:
              `${alreadyInvited ? "Already invited" : "Invited"} ${email} as ${role}. No email is sent: give them this link, ` +
              `which works until ${expiresAt.slice(0, 16).replace("T", " ")} UTC and only for them, signed in with that ` +
              `verified email:\n${invitationUrl}`,
          },
        ],
        structuredContent: { email, role, invitation_url: invitationUrl, expires_at: expiresAt, already_invited: alreadyInvited },
      };
    },
  );
}
