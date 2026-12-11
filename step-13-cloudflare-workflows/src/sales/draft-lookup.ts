import type { ClientBase } from "pg";

// add_to_draft checks what it is given against the caller's company before
// it touches the draft, so a wrong id is caught now, not at submit time.
// Runs inside forTenant like every query. A missing id and another company's
// id get the same answer (null), so the reply can't reveal what exists
// elsewhere. submit_draft checks again (createOrder), because a product can
// be removed between adding and submitting.

export type DraftNames = { customer: string | null; product: string | null };

export async function draftNames(
  db: ClientBase,
  orgId: string,
  ids: { customer_id?: number; product_id: number },
): Promise<DraftNames> {
  const product = await db.query<{ name: string }>(
    "select name from products where org_id = $1 and product_id = $2",
    [orgId, ids.product_id],
  );
  const customer =
    ids.customer_id === undefined
      ? undefined
      : await db.query<{ name: string }>("select name from customers where org_id = $1 and customer_id = $2", [orgId, ids.customer_id]);
  return { product: product.rows[0]?.name ?? null, customer: customer?.rows[0]?.name ?? null };
}
