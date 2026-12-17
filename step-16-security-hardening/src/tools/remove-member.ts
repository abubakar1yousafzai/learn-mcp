import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { getAuth } from "../auth/auth";
import { errorForLog } from "../db/log-error";
import { tenantOf } from "../tenant/context";
import { forbidden, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";
import { confirm, confirmationTokenField } from "./confirm";

// Removes a person from the caller's company. Like invite_member, it writes
// through Better Auth's database adapter (the plugin's endpoint wants a
// browser session), for the company in the tenant context only, and checks
// the admin role itself.
//
// The person is named by email, never by user id: no tool takes a user or
// company id (AGENTS.md, multi-tenancy).
//
// What happens to them (book lesson 18.14):
// - their membership row goes, so their very next /mcp call for this company
//   is refused with 403 (src/index.ts reads membership on every request),
//   even though their access token has minutes left;
// - their refresh tokens and consent for this company are deleted, so their
//   client can't quietly get a fresh token for it either;
// - their account, and their other companies, are untouched.

const inputSchema = z.object({
  email: z
    .email({ error: "email must be the person's email address, like ana@example.com." })
    .max(254, { error: "email is too long." })
    .describe("The email address of the person to remove, as shown by list_company_members."),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  email: z.string(),
  removed: z.boolean().describe("True once the person is no longer in the company."),
  rejoins_through_sso: z
    .boolean()
    .describe("True when the company signs staff in through its identity provider: the person must be removed there too."),
});

// One reply for "no such account" and "not in this company", so the tool
// can't be used to find out whether someone has a Stockroom account.
const NOT_A_MEMBER = (email: string) =>
  `${email} is not a member of this company. Check the address with list_company_members.`;

export function registerRemoveMember(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the signed-in user's company, by email. They lose access to this company's data on " +
        "their next request; their account and any other companies stay. You can't remove yourself. The user must " +
        "confirm: their app asks them to type the email, or, if it can't, the first call returns a summary and a " +
        "confirmation_token to send back after they say yes. Only company admins may use this; for anyone else it " +
        "returns a permission error, so do not retry it.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // Takes access away (destructive); removing someone already gone
      // changes nothing more (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email: rawEmail, confirmation_token }, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "remove_member");
      if (limited) return limited;

      const { orgId, userId, role } = tenantOf(ctx);
      if (role !== "admin") return forbidden("remove people");

      const email = rawEmail.toLowerCase();
      let db: Awaited<ReturnType<typeof getAuth>["$context"]>["adapter"];
      let user: { id: string } | null;
      let member: { id: string } | null;
      try {
        db = (await getAuth().$context).adapter;
        user = await db.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: email }] });
        member = user
          ? await db.findOne<{ id: string }>({
              model: "member",
              where: [
                { field: "organizationId", value: orgId },
                { field: "userId", value: user.id },
              ],
            })
          : null;
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_storage_error", tool: "remove_member", error: errorForLog(error) }));
        return toolError("The member could not be looked up just now. Try once more; if it fails again, tell the user.");
      }
      if (!user || !member) return toolError(NOT_A_MEMBER(email));
      // Removing yourself could leave the company with no admin at all.
      if (user.id === userId) {
        return toolError("You can't remove yourself. Ask another admin of this company to do it.");
      }

      // Only now, when the removal would work, ask the user to confirm it
      // (src/tools/confirm.ts): they type the person's email address.
      const outcome = await confirm(
        ctx,
        {
          tool: "remove_member",
          args: { email },
          summary:
            `Remove ${email} from this company. They lose access to its data on their next request, and their ` +
            "sign-in tokens for this company are deleted, so they must be invited again to come back. Their account " +
            "and any other companies they belong to stay.",
          phrase: email,
          phraseLabel: "the email address",
        },
        confirmation_token,
      );
      if (!outcome.confirmed) return outcome.result;

      let rejoinsThroughSso = false;
      try {
        await db.delete({ model: "member", where: [{ field: "id", value: member.id }] });

        // Their tokens and consent for THIS company only (referenceId is the
        // company the connection was made for).
        const theirsHere = [
          { field: "userId", value: user.id },
          { field: "referenceId", value: orgId },
        ];
        await db.deleteMany({ model: "oauthRefreshToken", where: theirsHere });
        await db.deleteMany({ model: "oauthAccessToken", where: theirsHere });
        await db.deleteMany({ model: "oauthConsent", where: theirsHere });

        // A company that signs staff in through its own identity provider
        // (SSO) has the IdP as its list of staff: the SSO plugin adds anyone
        // the IdP signs in back as member. Stockroom can't stop that, so the
        // admin is told to remove the person in the IdP as well.
        rejoinsThroughSso =
          (await db.findOne({ model: "ssoProvider", where: [{ field: "organizationId", value: orgId }] })) !== null;
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_storage_error", tool: "remove_member", error: errorForLog(error) }));
        return toolError(
          "The member could not be removed just now. Check with list_company_members whether they are still listed; " +
            "if so, try once more. If it fails again, tell the user.",
        );
      }

      const ssoNote = rejoinsThroughSso
        ? " This company signs staff in through its identity provider (SSO): unless they are removed there too, " +
          "their next sign-in through it adds them back as a member. Tell the user to remove them in the identity provider."
        : "";
      return {
        content: [{ type: "text", text: `Removed ${email} from this company. They lose access on their next request.${ssoNote}` }],
        structuredContent: { email, removed: true, rejoins_through_sso: rejoinsThroughSso },
      };
    },
  );
}
