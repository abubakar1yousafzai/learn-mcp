import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type DbClient, forTenant } from "../db/tenant";
import { tenantOf } from "../tenant/context";

// Each company's own settings for Stockroom Inventory. Neon's company_settings
// table (migration 0003) is the only copy: row-level security like every
// business table, read through forTenant. No KV cache (the KV extra was left
// out, NOTES.md): one small row by primary key is quick through Hyperdrive,
// and a manager's change shows on the very next read.

export const settingsSchema = z.object({
  currency: z.string().describe("ISO 4217 currency code, e.g. USD, PKR or EUR. Unit costs and stock values are in it."),
  default_lead_time_days: z
    .number()
    .int()
    .describe("Days a supplier usually takes to deliver, used when a supplier has no lead time of its own."),
  po_reminder_days: z
    .number()
    .int()
    .describe("How often, in days, an approved purchase order that hasn't arrived is checked and marked overdue."),
  updated_at: z.string().describe("When a manager last saved these settings, ISO 8601 in UTC."),
});
export type Settings = z.infer<typeof settingsSchema>;

// What may change. Each field optional: an update sends only what changes.
export type SettingsChange = Partial<Omit<Settings, "updated_at">>;

type Row = { currency: string; default_lead_time_days: number; po_reminder_days: number; updated_at: Date };

const COLUMNS = "currency, default_lead_time_days, po_reminder_days, updated_at";

function fromRow(row: Row): Settings {
  return {
    currency: row.currency,
    default_lead_time_days: Number(row.default_lead_time_days),
    po_reminder_days: Number(row.po_reminder_days),
    updated_at: row.updated_at.toISOString(),
  };
}

async function selectSettings(db: DbClient, orgId: string, lock = false): Promise<Settings | null> {
  // `where org_id = $1` as well as row-level security: the policy is the
  // second guard, not the only one.
  const { rows } = await db.query<Row>(`select ${COLUMNS} from company_settings where org_id = $1${lock ? " for update" : ""}`, [orgId]);
  return rows[0] ? fromRow(rows[0]) : null;
}

// The company's settings, or null if a manager has never saved them.
export async function readSettings(ctx: ServerContext): Promise<Settings | null> {
  const { orgId } = tenantOf(ctx);
  return forTenant(ctx, (db) => selectSettings(db, orgId));
}

// Saving settings for the first time needs the currency (the two day counts
// have defaults in the table).
export class SettingsIncomplete extends Error {}

// Saves a change in one transaction: the row is locked while the change is
// merged in, so two managers saving at once can't lose each other's field.
export async function writeSettings(ctx: ServerContext, change: SettingsChange): Promise<Settings> {
  const { orgId, userId } = tenantOf(ctx);

  return forTenant(ctx, async (db) => {
    const current = await selectSettings(db, orgId, true);
    const next = { ...current, ...change };
    if (next.currency === undefined) {
      throw new SettingsIncomplete("This company has no settings yet, so the first save needs the currency.");
    }
    const { rows } = await db.query<Row>(
      `insert into company_settings (org_id, currency, default_lead_time_days, po_reminder_days, updated_by)
       values ($1, $2, coalesce($3, 7), coalesce($4, 3), $5)
       on conflict (org_id) do update set
         currency = excluded.currency,
         default_lead_time_days = excluded.default_lead_time_days,
         po_reminder_days = excluded.po_reminder_days,
         updated_by = excluded.updated_by,
         updated_at = now()
       returning ${COLUMNS}`,
      [orgId, next.currency, next.default_lead_time_days ?? null, next.po_reminder_days ?? null, userId],
    );
    return fromRow(rows[0]!);
  });
}
