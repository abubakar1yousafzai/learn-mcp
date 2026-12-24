import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { tenantOf } from "../tenant/context";
import { companyObjectName, tenantObjectName } from "../tenant/names";
import type { CompanyUsage, UsageOwner } from "./company-usage";

// The only way code reaches a CompanyUsage object (architecture rule 2c).
//
// For a tool call: the name is tenantObjectName(ctx, "company"), org:<orgId>,
// from the verified token's company. Never from tool input, so no caller can
// read or spend another company's credits.
export function companyUsageFor(ctx: ServerContext): { stub: DurableObjectStub<CompanyUsage>; owner: UsageOwner } {
  return {
    // cf's generated types can't see which class a bindings.durableObject()
    // serves, so COMPANY_USAGE comes out untyped; this names it.
    stub: (env.COMPANY_USAGE as DurableObjectNamespace<CompanyUsage>).getByName(tenantObjectName(ctx, "company")),
    owner: { orgId: tenantOf(ctx).orgId },
  };
}

// For the Stripe webhook, which has no request context: only for a company it
// has just found from its own record of a Checkout session.
export function companyUsageOf(orgId: string): { stub: DurableObjectStub<CompanyUsage>; owner: UsageOwner } {
  return {
    stub: (env.COMPANY_USAGE as DurableObjectNamespace<CompanyUsage>).getByName(companyObjectName(orgId)),
    owner: { orgId },
  };
}
