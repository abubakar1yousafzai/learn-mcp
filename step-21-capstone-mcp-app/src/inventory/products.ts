// Products and stock on hand, for one company.
//
// Every function takes a connection that forTenant (src/db/tenant.ts) opened,
// with the company set for its transaction, so row-level security limits
// every row to the signed-in company. Each query still says
// `where org_id = $1`: the policy is the second guard, not the only one.
import type { DbClient } from "../db/tenant";
import type { StockLevel } from "../schemas/inventory";

type StockRow = {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_quantity: number;
  unit_cost_cents: number;
  supplier_id: number | null;
  supplier: string | null;
  active: boolean;
};

const STOCK_COLUMNS = `
  p.sku, p.name, p.unit, s.on_hand, p.reorder_point, p.reorder_quantity, p.unit_cost_cents,
  p.supplier_id, sup.name as supplier, p.active`;

const STOCK_FROM = `
  from products p
  join stock_levels s on s.org_id = p.org_id and s.product_id = p.product_id
  left join suppliers sup on sup.org_id = p.org_id and sup.supplier_id = p.supplier_id`;

const toLevel = (row: StockRow): StockLevel => ({ ...row, low: row.on_hand <= row.reorder_point });

export type StockPage = { levels: StockLevel[]; next_after: string | null };

// One page of stock levels, in SKU order. `after` is the last SKU of the
// previous page (keyset paging: a new product can't shift a page). Inactive
// products are left out unless asked for.
export async function listStockLevels(
  db: DbClient,
  orgId: string,
  { lowOnly, includeInactive, after, limit }: { lowOnly: boolean; includeInactive: boolean; after: string | null; limit: number },
): Promise<StockPage> {
  const { rows } = await db.query<StockRow>(
    `select ${STOCK_COLUMNS} ${STOCK_FROM}
      where p.org_id = $1
        and ($2::boolean = false or s.on_hand <= p.reorder_point)
        and ($3::boolean = true or p.active)
        and ($4::text is null or p.sku > $4)
      order by p.sku
      limit $5`,
    [orgId, lowOnly, includeInactive, after, limit + 1],
  );
  const page = rows.slice(0, limit).map(toLevel);
  return { levels: page, next_after: rows.length > limit ? page.at(-1)!.sku : null };
}

export async function stockLevelsForSkus(db: DbClient, orgId: string, skus: string[]): Promise<StockLevel[]> {
  const { rows } = await db.query<StockRow>(
    `select ${STOCK_COLUMNS} ${STOCK_FROM} where p.org_id = $1 and p.sku = any($2::text[]) order by p.sku`,
    [orgId, skus],
  );
  return rows.map(toLevel);
}

export type ProductInput = {
  sku: string;
  name: string;
  description?: string | null;
  unit?: string;
  unit_cost_cents: number;
  reorder_point?: number;
  reorder_quantity?: number;
  supplier_id?: number | null;
  active?: boolean;
};

// The text a product's catalog embedding is made from: its name and
// description, so "something waterproof" finds a product whose description
// says rain-proof.
export const catalogText = (p: { name: string; description?: string | null }): string =>
  p.description ? `${p.name}. ${p.description}` : p.name;

export class SupplierNotFound extends Error {}

// Adds a product, or updates the one with this SKU. Returns whether it was
// new. The embedding is made by the caller (src/ai/embed.ts) before the
// transaction, so no network call holds a database transaction open.
export async function upsertProduct(
  db: DbClient,
  orgId: string,
  userId: string,
  input: ProductInput,
  embedding: { vector: string; model: string },
): Promise<{ created: boolean }> {
  if (input.supplier_id != null) {
    const supplier = await db.query("select 1 from suppliers where org_id = $1 and supplier_id = $2", [orgId, input.supplier_id]);
    if (supplier.rowCount === 0) throw new SupplierNotFound(`No supplier ${input.supplier_id} in this company.`);
  }
  // xmax = 0 only on a row this statement inserted: the usual way to tell an
  // insert from an update in one upsert.
  const { rows } = await db.query<{ created: boolean }>(
    `insert into products (org_id, sku, name, description, unit, unit_cost_cents, reorder_point, reorder_quantity,
                           supplier_id, active, description_embedding, description_model, updated_by)
     values ($1, $2, $3, $4, coalesce($5, 'each'), $6, coalesce($7, 0), coalesce($8, 1), $9, coalesce($10, true),
             $11::vector, $12, $13)
     on conflict (org_id, sku) do update set
       name = excluded.name,
       description = excluded.description,
       unit = coalesce($5, products.unit),
       unit_cost_cents = excluded.unit_cost_cents,
       reorder_point = coalesce($7, products.reorder_point),
       reorder_quantity = coalesce($8, products.reorder_quantity),
       supplier_id = case when $14::boolean then excluded.supplier_id else products.supplier_id end,
       active = coalesce($10, products.active),
       description_embedding = excluded.description_embedding,
       description_model = excluded.description_model,
       updated_by = excluded.updated_by,
       updated_at = now()
     returning (xmax = 0) as created`,
    [
      orgId,
      input.sku,
      input.name,
      input.description ?? null,
      input.unit ?? null,
      input.unit_cost_cents,
      input.reorder_point ?? null,
      input.reorder_quantity ?? null,
      input.supplier_id ?? null,
      input.active ?? null,
      embedding.vector,
      embedding.model,
      userId,
      input.supplier_id !== undefined,
    ],
  );
  return { created: rows[0]!.created };
}
