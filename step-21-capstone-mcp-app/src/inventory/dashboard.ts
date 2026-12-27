// The figures behind the reorder form and the inventory dashboard, for one
// company, in the transaction forTenant opened (company set, row-level
// security on). Every query still says `where org_id = $1`.
import type { DbClient } from "../db/tenant";
import type { StockLevel } from "../schemas/inventory";
import type { PoSummary } from "../schemas/inventory";
import { listPurchaseOrders } from "./purchase-orders";
import { listStockLevels } from "./products";
import { listSuppliers } from "./suppliers";

// The company's currency, or null before a manager saves the settings.
// Money stays in cents; the widgets show it in this currency.
export async function companyCurrency(db: DbClient, orgId: string): Promise<string | null> {
  const { rows } = await db.query<{ currency: string }>("select currency from company_settings where org_id = $1", [orgId]);
  return rows[0]?.currency ?? null;
}

// Every low product, at most this many: a form or panel longer than this
// stops being something a person reads.
export const MAX_LOW = 50;

export type ReorderChoices = {
  currency: string | null;
  suppliers: { supplier_id: number; name: string; lead_time_days: number | null }[];
  products: StockLevel[]; // active products, low ones first
  more_products: boolean;
};

// What the reorder form offers: the suppliers, and the active products with
// the low ones first, so the form can start with what needs ordering.
export async function reorderChoices(db: DbClient, orgId: string): Promise<ReorderChoices> {
  const suppliers = await listSuppliers(db, orgId, { after: null, limit: 50 });
  const page = await listStockLevels(db, orgId, { lowOnly: false, includeInactive: false, after: null, limit: MAX_LOW });
  const products = [...page.levels].sort((x, y) => Number(y.low) - Number(x.low) || x.sku.localeCompare(y.sku));
  return {
    currency: await companyCurrency(db, orgId),
    suppliers: suppliers.suppliers.map(({ supplier_id, name, lead_time_days }) => ({ supplier_id, name, lead_time_days })),
    products,
    more_products: page.next_after !== null,
  };
}

export type InventoryDashboard = {
  currency: string | null;
  stock_value_cents: number;
  products: number;
  low_count: number;
  orders: { waiting: number; open: number; late: number; open_value_cents: number };
  low: StockLevel[];
  late: PoSummary[];
  waiting: PoSummary[];
};

const PANEL_ROWS = 5;

export async function inventoryDashboard(db: DbClient, orgId: string): Promise<InventoryDashboard> {
  const totals = await db.query<{ products: number; low_count: number; stock_value_cents: string }>(
    `select count(*)::int as products,
            count(*) filter (where s.on_hand <= p.reorder_point)::int as low_count,
            coalesce(sum(s.on_hand::bigint * p.unit_cost_cents), 0)::text as stock_value_cents
       from products p
       join stock_levels s on s.org_id = p.org_id and s.product_id = p.product_id
      where p.org_id = $1 and p.active`,
    [orgId],
  );
  const orders = await db.query<{ waiting: number; open: number; late: number; open_value_cents: string }>(
    `select count(*) filter (where po.status = 'submitted')::int as waiting,
            count(*)::int as open,
            count(*) filter (where po.status = 'overdue' or (po.status in ('approved', 'sent') and po.expected_date < current_date))::int as late,
            coalesce(sum((select sum(l.quantity::bigint * l.unit_cost_cents) from purchase_order_lines l
                           where l.org_id = po.org_id and l.purchase_order_id = po.purchase_order_id)), 0)::text as open_value_cents
       from purchase_orders po
      where po.org_id = $1 and po.status in ('submitted', 'approved', 'sent', 'overdue')`,
    [orgId],
  );
  const low = await listStockLevels(db, orgId, { lowOnly: true, includeInactive: false, after: null, limit: PANEL_ROWS });
  const late = await listPurchaseOrders(db, orgId, { filter: "late", before: null, limit: PANEL_ROWS });
  const waiting = await listPurchaseOrders(db, orgId, { filter: "waiting", before: null, limit: PANEL_ROWS });
  const t = totals.rows[0]!;
  const o = orders.rows[0]!;
  return {
    currency: await companyCurrency(db, orgId),
    stock_value_cents: Number(t.stock_value_cents),
    products: t.products,
    low_count: t.low_count,
    orders: { waiting: o.waiting, open: o.open, late: o.late, open_value_cents: Number(o.open_value_cents) },
    low: low.levels,
    late: late.orders,
    waiting: waiting.orders,
  };
}
