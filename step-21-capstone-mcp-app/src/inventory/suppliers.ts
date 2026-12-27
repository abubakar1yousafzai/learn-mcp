// A company's suppliers, in the transaction forTenant opened.
import type { DbClient } from "../db/tenant";
import type { Supplier } from "../schemas/inventory";

const COLUMNS = "supplier_id, name, contact_email, contact_phone, lead_time_days, note";

export async function listSuppliers(
  db: DbClient,
  orgId: string,
  { after, limit }: { after: number | null; limit: number },
): Promise<{ suppliers: Supplier[]; next_after: number | null }> {
  const { rows } = await db.query<Supplier>(
    `select ${COLUMNS} from suppliers
      where org_id = $1 and ($2::integer is null or supplier_id > $2)
      order by supplier_id
      limit $3`,
    [orgId, after, limit + 1],
  );
  const page = rows.slice(0, limit);
  return { suppliers: page, next_after: rows.length > limit ? page.at(-1)!.supplier_id : null };
}

export type SupplierInput = {
  supplier_id?: number;
  name: string;
  contact_email?: string | null;
  contact_phone?: string | null;
  lead_time_days?: number | null;
  note?: string | null;
};

export type UpsertSupplierResult =
  | { status: "created" | "updated"; supplier: Supplier }
  | { status: "not_found" }
  | { status: "name_taken"; supplier_id: number };

// With supplier_id: update that supplier. Without: add a new one. A name
// already used by another supplier of the company is refused, naming it, so
// the model can update that one instead of making a twin.
export async function upsertSupplier(db: DbClient, orgId: string, userId: string, input: SupplierInput): Promise<UpsertSupplierResult> {
  const twin = await db.query<{ supplier_id: number }>(
    "select supplier_id from suppliers where org_id = $1 and lower(name) = lower($2) and ($3::integer is null or supplier_id <> $3)",
    [orgId, input.name, input.supplier_id ?? null],
  );
  if (twin.rows[0]) return { status: "name_taken", supplier_id: twin.rows[0].supplier_id };

  const values = [
    orgId,
    input.name,
    input.contact_email ?? null,
    input.contact_phone ?? null,
    input.lead_time_days ?? null,
    input.note ?? null,
    userId,
  ];
  if (input.supplier_id === undefined) {
    const { rows } = await db.query<Supplier>(
      `insert into suppliers (org_id, name, contact_email, contact_phone, lead_time_days, note, updated_by)
       values ($1, $2, $3, $4, $5, $6, $7) returning ${COLUMNS}`,
      values,
    );
    return { status: "created", supplier: rows[0]! };
  }
  const { rows } = await db.query<Supplier>(
    `update suppliers set name = $2, contact_email = $3, contact_phone = $4, lead_time_days = $5, note = $6,
            updated_by = $7, updated_at = now()
      where org_id = $1 and supplier_id = $8
      returning ${COLUMNS}`,
    [...values, input.supplier_id],
  );
  return rows[0] ? { status: "updated", supplier: rows[0] } : { status: "not_found" };
}
