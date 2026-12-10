import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { errorForLog } from "../db/log-error";
import { forTenant } from "../db/tenant";
import { tenantOf } from "../tenant/context";
import { tenantKey } from "../tenant/names";

// Each company's sales playbook (migration 0012): its monthly revenue
// target, product terms and sign-off steps. Neon's company_playbook table is
// the truth, and Workers KV keeps a short copy, exactly like the company
// settings (src/settings/settings.ts): skills/list runs on most connections,
// so most of its reads should skip the database.
//
// The KV key is always tenantKey(ctx, "playbook") = org:<orgId>:playbook,
// from the verified company. The cached value also carries its company, and
// a value whose company doesn't match the caller's is ignored.

const CACHE_TTL_SECONDS = 60;

// The limits, in one place: the tool's input schema and the rendered skill
// both use them. Short on purpose: a playbook is a few facts, not an essay,
// and every character lands in the model's context once the skill loads.
export const PLAYBOOK_LIMITS = {
  productTerms: 10,
  productChars: 80,
  termsChars: 200,
  signOffSteps: 8,
  stepChars: 200,
} as const;

export const productTermSchema = z.object({
  product: z.string().describe("The product (or product group) the terms are for."),
  terms: z.string().describe("The terms for it, in one line."),
});

export const playbookSchema = z.object({
  monthly_revenue_target: z.number().describe("The company's revenue target for one month, in dollars, like get_sales_summary's revenue."),
  product_terms: z.array(productTermSchema).describe("Terms for particular products, such as minimum orders or discounts."),
  sign_off_steps: z.array(z.string()).describe("What someone does before a monthly review counts as done, in order."),
  updated_at: z.string().describe("When an admin last saved the playbook, ISO 8601 in UTC."),
});
export type Playbook = z.infer<typeof playbookSchema>;
export type PlaybookChange = Omit<Playbook, "updated_at">;

// What sits in KV: the playbook plus whose it is.
const cachedSchema = playbookSchema.extend({ orgId: z.string() });

type Row = {
  monthly_revenue_target: string;
  product_terms: unknown;
  sign_off_steps: unknown;
  updated_at: Date;
};

// jsonb comes back already parsed. Checked again on the way out, so a row
// changed by hand in the console can't put anything but strings in a skill.
const storedSchema = z.object({
  product_terms: z.array(productTermSchema),
  sign_off_steps: z.array(z.string()),
});

function fromRow(row: Row): Playbook {
  const stored = storedSchema.parse({ product_terms: row.product_terms, sign_off_steps: row.sign_off_steps });
  return {
    // numeric comes back as text from pg, so 12500.50 stays exact until here.
    monthly_revenue_target: Number(row.monthly_revenue_target),
    product_terms: stored.product_terms,
    sign_off_steps: stored.sign_off_steps,
    updated_at: row.updated_at.toISOString(),
  };
}

const SELECT_SQL = `select monthly_revenue_target, product_terms, sign_off_steps, updated_at
                      from company_playbook where org_id = $1`;

// The company's playbook, or null if an admin has never saved one. A KV
// failure never fails the call: the database answers instead.
export async function readPlaybook(ctx: ServerContext): Promise<Playbook | null> {
  const { orgId } = tenantOf(ctx);
  const key = tenantKey(ctx, "playbook");

  try {
    const cached = cachedSchema.safeParse(await env.CONFIG_CACHE.get(key, "json"));
    if (cached.success && cached.data.orgId === orgId) {
      const { orgId: _owner, ...playbook } = cached.data;
      return playbook;
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "playbook_cache_read_error", error: errorForLog(error) }));
  }

  const playbook = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<Row>(SELECT_SQL, [orgId]);
    return rows[0] ? fromRow(rows[0]) : null;
  });
  // "Not saved yet" isn't cached, so the first save shows up at once.
  if (playbook) {
    try {
      await env.CONFIG_CACHE.put(key, JSON.stringify({ ...playbook, orgId }), { expirationTtl: CACHE_TTL_SECONDS });
    } catch (error) {
      console.error(JSON.stringify({ event: "playbook_cache_write_error", error: errorForLog(error) }));
    }
  }
  return playbook;
}

export type PlaybookWrite = { playbook: Playbook; cacheCleared: boolean };

async function upsert(db: Client, orgId: string, userId: string, change: PlaybookChange): Promise<Playbook> {
  const { rows } = await db.query<Row>(
    `insert into company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
     values ($1, $2, $3::jsonb, $4::jsonb, $5)
     on conflict (org_id) do update set
       monthly_revenue_target = excluded.monthly_revenue_target,
       product_terms = excluded.product_terms,
       sign_off_steps = excluded.sign_off_steps,
       updated_by = excluded.updated_by,
       updated_at = now()
     returning monthly_revenue_target, product_terms, sign_off_steps, updated_at`,
    [orgId, change.monthly_revenue_target, JSON.stringify(change.product_terms), JSON.stringify(change.sign_off_steps), userId],
  );
  return fromRow(rows[0]!);
}

// Replaces the whole playbook in one transaction, then deletes the cached
// copy so the next skills/list sees it (and its new digest) at once.
export async function writePlaybook(ctx: ServerContext, change: PlaybookChange): Promise<PlaybookWrite> {
  const { orgId, userId } = tenantOf(ctx);
  const playbook = await forTenant(ctx, (db) => upsert(db, orgId, userId, change));

  // After the commit, never before: a read between a delete and the commit
  // would put the old playbook straight back in the cache.
  let cacheCleared = true;
  try {
    await env.CONFIG_CACHE.delete(tenantKey(ctx, "playbook"));
  } catch (error) {
    cacheCleared = false;
    console.error(JSON.stringify({ event: "playbook_cache_delete_error", error: errorForLog(error) }));
  }
  return { playbook, cacheCleared };
}
