import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { type ApproveResult, approveReportRun } from "../reports/runs";
import { type ReportApproval, reportApprovalSchema as outputSchema } from "../schemas/reports";
import { tenantOf } from "../tenant/context";
import { forbidden, storageError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// Approves a saved sales report (step 13), so its run publishes it.
//
// Admins only (the role from step 4, read from the member table on this
// request), and never the person who started the report: a second pair of
// eyes. The tool only sends the approval event to the run. The run itself
// checks again, in D1, right before publishing, that the approver is still
// an admin and the starter still a member, because either may change in
// between; if not, it ends the report as refused with the reason.

const inputSchema = z.object({
  run_id: z
    .uuid({ error: "run_id must be the id generate_sales_report returned, like 0b9c6d1e-...." })
    .describe("The run_id of the report to approve, from generate_sales_report or get_report_status."),
});

const NOT_READY: Record<string, string> = {
  running: "is still being built. Check it with get_report_status and approve it once it is ready.",
  refused: "was refused, so it can't be approved. Start a new report.",
  expired: "expired before anyone approved it. Start a new report.",
  failed: "failed, so there is nothing to approve. Start a new report.",
};

function refusal(result: Exclude<ApproveResult, { kind: "sent" | "already_published" }>, runId: string) {
  switch (result.kind) {
    case "not_found":
      return toolError(`No sales report ${runId} was found in your company. Check the run_id with the person who started it.`);
    case "own_report":
      return toolError(
        `You started report ${runId}, so a different company admin must approve it. Do not retry; ask another admin.`,
      );
    case "not_ready":
      return toolError(`Report ${runId} ${NOT_READY[result.status] ?? `is ${result.status}.`}`);
  }
}

export function registerApproveReport(server: McpServer): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve sales report",
      description:
        "Approve a sales report that is ready (status awaiting_approval), so it is published. Only company admins may " +
        "approve, and never a report they started themselves: another admin must. Call it directly with the run_id " +
        "the colleague shared: get_report_status only shows the caller's own reports, so don't look the report up " +
        "there first. Ask the user to confirm before " +
        "approving. It answers at once; the report is published a moment later, after the server checks the approver " +
        "is still an admin, so follow it with get_report_status. Approving the same report again does no harm.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // Changes a report's status (not read only), but only moves it forward
      // to published and removes nothing (not destructive). The same approval
      // twice publishes it once (idempotent). Only this company's data (not
      // open world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }, ctx) => {
      const limited = await checkWriteLimit(ctx, "approve_report");
      if (limited) return limited;

      if (tenantOf(ctx).role !== "admin") return forbidden("approve sales reports");

      let result: ApproveResult;
      try {
        result = await approveReportRun(ctx, run_id);
      } catch (error) {
        return storageError("approve_report", error, "Nothing was approved, so the same call is safe to make once more.");
      }
      if (result.kind !== "sent" && result.kind !== "already_published") return refusal(result, run_id);

      const approval: ReportApproval = {
        run_id,
        status: result.kind === "sent" ? "approval_sent" : "already_published",
      };
      const text =
        result.kind === "sent"
          ? `Approval sent for report ${run_id}. It will be published in a moment, once the server has checked you are ` +
            "still an admin; check with get_report_status."
          : `Report ${run_id} is already published. Nothing more to do.`;
      return { content: [{ type: "text", text }], structuredContent: approval };
    },
  );
}
