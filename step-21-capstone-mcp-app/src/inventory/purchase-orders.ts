// Purchase orders, for one company, in the transaction forTenant opened.
//
// Each change of status is one UPDATE that names the statuses it may start
// from (`where status = any(...)`), so two managers acting at once can't both
// win: the second update finds no row in a status it may change, and is told
// what the order's status is now.
import type { DbClient } from "../db/tenant";
import type { PoStatus, PoSummary, PurchaseOrder } from "../schemas/inventory";

// "Late": approved or sent, past its expected date, not received. The
// approval Workflow (instruction 6) also marks such an order overdue; until
// then a list still shows it as late.
const LATE = `(po.status = 'overdue' or (po.status in ('approved', 'sent') and po.expected_date < current_date))`;

type SummaryRow = Omit<PoSummary, "expected_date" | "created_at" | "total_cents" | "line_count"> & {
  expected_date: string | null;
  created_at: Date;
  total_cents: string;
  line_count: number;
};

const SUMMARY_SELECT = `
  select po.po_number, po.status, ${LATE} as late, po.supplier_id, s.name as supplier,
         to_char(po.expected_date, 'YYYY-MM-DD') as expected_date,
         coalesce(sum(l.quantity::bigint * l.unit_cost_cents), 0)::text as total_cents,
         count(l.product_id)::int as line_count, po.created_at
    from purchase_orders po
    join suppliers s on s.org_id = po.org_id and s.supplier_id = po.supplier_id
    left join purchase_order_lines l on l.org_id = po.org_id and l.purchase_order_id = po.purchase_order_id`;

const toSummary = (row: SummaryRow): PoSummary => ({
  po_number: row.po_number,
  status: row.status,
  late: row.late,
  supplier_id: row.supplier_id,
  supplier: row.supplier,
  expected_date: row.expected_date,
  total_cents: Number(row.total_cents),
  line_count: row.line_count,
  created_at: row.created_at.toISOString(),
});

// Which orders a list shows:
//   open      waiting, approved, sent or overdue: not finished yet
//   late      open and past the expected date
//   waiting   submitted, waiting for a manager
//   finished  received, rejected or cancelled
//   all       everything
export const PO_FILTERS = ["open", "late", "waiting", "finished", "all"] as const;
export type PoFilter = (typeof PO_FILTERS)[number];

const FILTER_SQL: Record<PoFilter, string> = {
  open: "po.status in ('submitted', 'approved', 'sent', 'overdue')",
  late: LATE,
  waiting: "po.status = 'submitted'",
  finished: "po.status in ('received', 'rejected', 'cancelled')",
  all: "true",
};

// Newest first; `before` is the last po_number of the previous page.
export async function listPurchaseOrders(
  db: DbClient,
  orgId: string,
  { filter, before, limit }: { filter: PoFilter; before: number | null; limit: number },
): Promise<{ orders: PoSummary[]; next_before: number | null }> {
  const { rows } = await db.query<SummaryRow>(
    `${SUMMARY_SELECT}
      where po.org_id = $1 and ${FILTER_SQL[filter]} and ($2::integer is null or po.po_number < $2)
      group by po.org_id, po.purchase_order_id, s.name
      order by po.po_number desc
      limit $3`,
    [orgId, before, limit + 1],
  );
  const page = rows.slice(0, limit).map(toSummary);
  return { orders: page, next_before: rows.length > limit ? page.at(-1)!.po_number : null };
}

type DetailRow = SummaryRow & {
  note: string | null;
  created_by: string;
  decided_at: Date | null;
  decision_reason: string | null;
  received_at: Date | null;
};

export async function getPurchaseOrder(db: DbClient, orgId: string, userId: string, poNumber: number): Promise<PurchaseOrder | null> {
  const { rows } = await db.query<DetailRow>(
    `${SUMMARY_SELECT.replace("select po.po_number", "select po.note, po.created_by, po.decided_at, po.decision_reason, po.received_at, po.po_number")}
      where po.org_id = $1 and po.po_number = $2
      group by po.org_id, po.purchase_order_id, s.name`,
    [orgId, poNumber],
  );
  const row = rows[0];
  if (!row) return null;
  const lines = await db.query<{ sku: string; name: string; quantity: number; unit_cost_cents: number }>(
    `select p.sku, p.name, l.quantity, l.unit_cost_cents
       from purchase_order_lines l
       join purchase_orders po on po.org_id = l.org_id and po.purchase_order_id = l.purchase_order_id
       join products p on p.org_id = l.org_id and p.product_id = l.product_id
      where l.org_id = $1 and po.po_number = $2
      order by p.sku`,
    [orgId, poNumber],
  );
  return {
    ...toSummary(row),
    note: row.note,
    created_by_you: row.created_by === userId,
    decided_at: row.decided_at?.toISOString() ?? null,
    decision_reason: row.decision_reason,
    received_at: row.received_at?.toISOString() ?? null,
    lines: lines.rows.map((line) => ({ ...line, line_total_cents: line.quantity * line.unit_cost_cents })),
  };
}

export type NewOrder = {
  supplierId: number;
  lines: { sku: string; quantity: number }[];
  note: string | null;
  expectedDate: string | null;
};

export type CreateResult =
  | { status: "created"; po_number: number }
  | { status: "unknown_supplier" }
  | { status: "unknown_skus"; skus: string[] }
  | { status: "inactive_skus"; skus: string[] };

export async function createPurchaseOrder(db: DbClient, orgId: string, userId: string, order: NewOrder): Promise<CreateResult> {
  const supplier = await db.query<{ lead_time_days: number | null }>(
    "select lead_time_days from suppliers where org_id = $1 and supplier_id = $2",
    [orgId, order.supplierId],
  );
  if (!supplier.rows[0]) return { status: "unknown_supplier" };

  const skus = order.lines.map((line) => line.sku);
  const products = await db.query<{ product_id: number; sku: string; active: boolean; unit_cost_cents: number }>(
    "select product_id, sku, active, unit_cost_cents from products where org_id = $1 and sku = any($2::text[])",
    [orgId, skus],
  );
  const bySku = new Map(products.rows.map((row) => [row.sku, row]));
  const unknown = skus.filter((sku) => !bySku.has(sku));
  if (unknown.length > 0) return { status: "unknown_skus", skus: unknown };
  const inactive = skus.filter((sku) => !bySku.get(sku)!.active);
  if (inactive.length > 0) return { status: "inactive_skus", skus: inactive };

  // The next number for this company. The lock (held to the end of this
  // transaction) makes two orders made at once take turns, so they can't
  // both pick the same number. It is per company: other companies never wait.
  await db.query("select pg_advisory_xact_lock(hashtext('po_number:' || $1))", [orgId]);
  const next = await db.query<{ n: number }>("select coalesce(max(po_number), 0) + 1 as n from purchase_orders where org_id = $1", [orgId]);
  const poNumber = next.rows[0]!.n;

  // No date given: today plus the supplier's lead time, or the company's
  // default (company_settings, 7 days when none is saved).
  const { rows } = await db.query<{ purchase_order_id: number }>(
    `insert into purchase_orders (org_id, po_number, supplier_id, note, expected_date, created_by)
     values ($1, $2, $3, $4,
             coalesce($5::date, current_date + coalesce($6::integer,
               (select default_lead_time_days from company_settings where org_id = $1), 7)),
             $7)
     returning purchase_order_id`,
    [orgId, poNumber, order.supplierId, order.note, order.expectedDate, supplier.rows[0].lead_time_days, userId],
  );
  const id = rows[0]!.purchase_order_id;
  await db.query(
    `insert into purchase_order_lines (org_id, purchase_order_id, product_id, quantity, unit_cost_cents)
     select $1, $2, line.product_id, line.quantity, line.cost
       from unnest($3::int[], $4::int[], $5::int[]) as line (product_id, quantity, cost)`,
    [
      orgId,
      id,
      order.lines.map((line) => bySku.get(line.sku)!.product_id),
      order.lines.map((line) => line.quantity),
      order.lines.map((line) => bySku.get(line.sku)!.unit_cost_cents),
    ],
  );
  return { status: "created", po_number: poNumber };
}

// The statuses each decision may start from, and where it leads.
export const DECISIONS = {
  approve: { from: ["submitted"], to: "approved" },
  reject: { from: ["submitted"], to: "rejected" },
  cancel: { from: ["submitted", "approved", "sent", "overdue"], to: "cancelled" },
} as const satisfies Record<string, { from: readonly PoStatus[]; to: PoStatus }>;
export type Decision = keyof typeof DECISIONS;

export type DecideResult = { status: "done"; to: PoStatus } | { status: "not_found" } | { status: "wrong_status"; current: PoStatus };

export async function decide(
  db: DbClient,
  orgId: string,
  userId: string,
  poNumber: number,
  decision: Decision,
  reason: string | null,
): Promise<DecideResult> {
  const rule = DECISIONS[decision];
  const updated = await db.query(
    `update purchase_orders
        set status = $4, decided_by = $3, decided_at = now(), decision_reason = $5, updated_at = now()
      where org_id = $1 and po_number = $2 and status = any($6::text[])`,
    [orgId, poNumber, userId, rule.to, reason, [...rule.from]],
  );
  if (updated.rowCount === 1) return { status: "done", to: rule.to };
  const now = await db.query<{ status: PoStatus }>("select status from purchase_orders where org_id = $1 and po_number = $2", [orgId, poNumber]);
  return now.rows[0] ? { status: "wrong_status", current: now.rows[0].status } : { status: "not_found" };
}

export type ReceiveResult =
  | { status: "received"; units: number; already: boolean }
  | { status: "not_found" }
  | { status: "wrong_status"; current: PoStatus };

// Records the delivery: one receipt movement per line, and the order marked
// received. Receiving twice changes nothing (the order is already received,
// and each receipt line is unique per order and product, migration 0005).
export async function receive(db: DbClient, orgId: string, userId: string, poNumber: number): Promise<ReceiveResult> {
  // Lock the order, so two people receiving the same delivery take turns.
  const order = await db.query<{ purchase_order_id: number; status: PoStatus }>(
    "select purchase_order_id, status from purchase_orders where org_id = $1 and po_number = $2 for update",
    [orgId, poNumber],
  );
  const row = order.rows[0];
  if (!row) return { status: "not_found" };
  const units = async () =>
    Number(
      (
        await db.query<{ n: string }>(
          "select coalesce(sum(quantity), 0)::text as n from purchase_order_lines where org_id = $1 and purchase_order_id = $2",
          [orgId, row.purchase_order_id],
        )
      ).rows[0]!.n,
    );
  if (row.status === "received") return { status: "received", units: await units(), already: true };
  if (!["approved", "sent", "overdue"].includes(row.status)) return { status: "wrong_status", current: row.status };

  await db.query(
    `insert into stock_movements (org_id, product_id, quantity, kind, reason, purchase_order_id, created_by)
     select l.org_id, l.product_id, l.quantity, 'receipt', $3, l.purchase_order_id, $4
       from purchase_order_lines l
      where l.org_id = $1 and l.purchase_order_id = $2
     on conflict (org_id, purchase_order_id, product_id, kind) do nothing`,
    [orgId, row.purchase_order_id, `delivery for PO-${poNumber}`, userId],
  );
  await db.query(
    `update purchase_orders set status = 'received', received_by = $3, received_at = now(), updated_at = now()
      where org_id = $1 and purchase_order_id = $2`,
    [orgId, row.purchase_order_id, userId],
  );
  return { status: "received", units: await units(), already: false };
}
