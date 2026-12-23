import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { errorForLog } from "../db/log-error";
import { forTenant } from "../db/tenant";
import { tenantOf } from "../tenant/context";
import { tenantKey } from "../tenant/names";

// Each company's own settings (book lesson 19.11): Neon's company_settings
// table is the truth (migration 0009, row-level security like every business
// table, in the company's own database), and Workers KV keeps a short copy so
// most reads skip the database.
//
// The KV key is always tenantKey(ctx, "settings") = org:<orgId>:settings,
// from the verified company, so one company's entry can never be read for
// another. The cached value also carries its company (orgId), and a value whose
// company doesn't match the caller's is ignored rather than trusted.

// How long a cached copy lives. 60 seconds is KV's minimum, and KV itself
// can take up to about a minute to show a change in every location, so a
// longer TTL would only add staleness. An update deletes the entry at once.
const CACHE_TTL_SECONDS = 60;

export const settingsSchema = z.object({
  currency: z.string().describe("ISO 4217 currency code, e.g. USD, PKR or EUR."),
  fiscal_year_start_month: z.number().int().describe("The month the company's fiscal year starts, 1 (January) to 12 (December)."),
  sales_threshold: z.number().describe("An order at or above this total counts as a large sale, in the company's currency."),
  // Step 15: the target for the sales.threshold_reached event.
  monthly_sales_target: z
    .number()
    .nullable()
    .describe("Monthly sales at or above this send the sales.threshold_reached event, in the company's currency; null means no target."),
  updated_at: z.string().describe("When an admin last saved these settings, ISO 8601 in UTC."),
});
export type Settings = z.infer<typeof settingsSchema>;

// What may change. Each field optional: an update sends only what changes.
export type SettingsChange = Partial<Omit<Settings, "updated_at">>;

// What sits in KV: the settings plus whose they are.
const cachedSchema = settingsSchema.extend({ orgId: z.string() });

export type SettingsRead = { settings: Settings | null; source: "cache" | "database" };

type Row = { currency: string; fiscal_year_start_month: number; sales_threshold: string; monthly_sales_target: string | null; updated_at: Date };

function fromRow(row: Row): Settings {
  return {
    currency: row.currency,
    fiscal_year_start_month: Number(row.fiscal_year_start_month),
    // numeric comes back as text from pg, so 1500.50 stays exact until here.
    sales_threshold: Number(row.sales_threshold),
    monthly_sales_target: row.monthly_sales_target === null ? null : Number(row.monthly_sales_target),
    updated_at: row.updated_at.toISOString(),
  };
}

async function selectSettings(db: Client, orgId: string, lock = false): Promise<Settings | null> {
  const { rows } = await db.query<Row>(
    `select currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_at
       from company_settings where org_id = $1${lock ? " for update" : ""}`,
    [orgId],
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

// The company's settings, or null if an admin has never saved them. A KV
// failure never fails the call: the database answers instead.
export async function readSettings(ctx: ServerContext): Promise<SettingsRead> {
  const { orgId } = tenantOf(ctx);
  const key = tenantKey(ctx, "settings");

  try {
    const cached = cachedSchema.safeParse(await env.CONFIG_CACHE.get(key, "json"));
    if (cached.success && cached.data.orgId === orgId) {
      const { orgId: _owner, ...settings } = cached.data;
      return { settings, source: "cache" };
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "settings_cache_read_error", error: errorForLog(error) }));
  }

  const settings = await forTenant(ctx, (db) => selectSettings(db, orgId));
  // Only real settings are cached. "Not set yet" isn't, so the first save
  // shows up on the very next read.
  if (settings) {
    try {
      await env.CONFIG_CACHE.put(key, JSON.stringify({ ...settings, orgId }), { expirationTtl: CACHE_TTL_SECONDS });
    } catch (error) {
      console.error(JSON.stringify({ event: "settings_cache_write_error", error: errorForLog(error) }));
    }
  }
  return { settings, source: "database" };
}

// Saving settings for the first time needs all three fields.
export class SettingsIncomplete extends Error {}

export type SettingsWrite = { settings: Settings; cacheCleared: boolean };

// Saves a change in one transaction (the row is locked while the change is
// merged in), then deletes the cached copy so the next read sees it.
export async function writeSettings(ctx: ServerContext, change: SettingsChange): Promise<SettingsWrite> {
  const { orgId, userId } = tenantOf(ctx);

  const settings = await forTenant(ctx, async (db) => {
    const current = await selectSettings(db, orgId, true);
    const next = { ...current, ...change };
    if (next.currency === undefined || next.fiscal_year_start_month === undefined || next.sales_threshold === undefined) {
      throw new SettingsIncomplete(
        "This company has no settings yet, so the first save needs all three: currency, fiscal_year_start_month and sales_threshold.",
      );
    }
    const { rows } = await db.query<Row>(
      `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_by)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (org_id) do update set
         currency = excluded.currency,
         fiscal_year_start_month = excluded.fiscal_year_start_month,
         sales_threshold = excluded.sales_threshold,
         monthly_sales_target = excluded.monthly_sales_target,
         updated_by = excluded.updated_by,
         updated_at = now()
       returning currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_at`,
      // The target is optional, also on the first save: null means none.
      [orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold, next.monthly_sales_target ?? null, userId],
    );
    return fromRow(rows[0]!);
  });

  // After the commit, never before: a read between a delete and the commit
  // would put the old value straight back in the cache.
  let cacheCleared = true;
  try {
    await env.CONFIG_CACHE.delete(tenantKey(ctx, "settings"));
  } catch (error) {
    cacheCleared = false;
    console.error(JSON.stringify({ event: "settings_cache_delete_error", error: errorForLog(error) }));
  }
  return { settings, cacheCleared };
}
