// Recording stock movements, for one company, in the transaction forTenant
// opened (company set, row-level security on).
//
// Stock on hand is the sum of movements (migration 0005), never a number a
// tool overwrites. To keep "how many are there?" and "take 5 out" from
// racing, the product's row is locked (SELECT ... FOR UPDATE) for the rest of
// the transaction: a second movement for the same product waits, then sees
// the first one's result. Other products are not held up.
import type { DbClient } from "../db/tenant";

// What record_stock_movement may record. Receipts come only from
// receive_purchase_order, so every delivery is tied to an order.
export type MovementRequest =
  | { kind: "issue"; quantity: number } // units taken out (positive)
  | { kind: "adjustment"; quantity: number } // signed: + found, - lost or damaged
  | { kind: "count"; counted: number }; // what a stock count found on the shelf

export type MovementInput = MovementRequest & {
  sku: string;
  reason: string;
  note: string | null;
  idempotencyKey: string;
};

export type MovementResult =
  | { status: "recorded"; movement_id: number; quantity: number; on_hand_before: number; on_hand: number; replayed: boolean }
  | { status: "no_change"; on_hand: number } // a count that matched the shelf
  | { status: "unknown_sku" }
  | { status: "inactive" }
  | { status: "not_enough"; on_hand: number; asked: number }
  | { status: "key_reused" }; // the idempotency key belongs to another movement

type Existing = { movement_id: string; product_id: number; quantity: number; kind: string };

export async function recordMovement(db: DbClient, orgId: string, userId: string, input: MovementInput): Promise<MovementResult> {
  const product = await db.query<{ product_id: number; active: boolean }>(
    "select product_id, active from products where org_id = $1 and sku = $2 for update",
    [orgId, input.sku],
  );
  const row = product.rows[0];
  if (!row) return { status: "unknown_sku" };

  const onHand = await currentOnHand(db, orgId, row.product_id);

  // The same key again: the client is retrying a call that may already have
  // worked. Answer with the first result instead of counting it twice, but
  // only if it really is the same movement.
  const earlier = await db.query<Existing>(
    "select movement_id, product_id, quantity, kind from stock_movements where org_id = $1 and idempotency_key = $2",
    [orgId, input.idempotencyKey],
  );
  const first = earlier.rows[0];
  if (first) {
    if (first.product_id !== row.product_id || first.kind !== input.kind) return { status: "key_reused" };
    return {
      status: "recorded",
      movement_id: Number(first.movement_id),
      quantity: first.quantity,
      on_hand_before: onHand - first.quantity,
      on_hand: onHand,
      replayed: true,
    };
  }

  if (!row.active) return { status: "inactive" };

  let quantity: number;
  switch (input.kind) {
    case "issue":
      if (input.quantity > onHand) return { status: "not_enough", on_hand: onHand, asked: input.quantity };
      quantity = -input.quantity;
      break;
    case "adjustment":
      if (onHand + input.quantity < 0) return { status: "not_enough", on_hand: onHand, asked: -input.quantity };
      quantity = input.quantity;
      break;
    case "count":
      quantity = input.counted - onHand;
      if (quantity === 0) return { status: "no_change", on_hand: onHand };
      break;
  }

  const inserted = await db.query<{ movement_id: string }>(
    `insert into stock_movements (org_id, product_id, quantity, kind, reason, note, idempotency_key, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     returning movement_id`,
    [orgId, row.product_id, quantity, input.kind, input.reason, input.note, input.idempotencyKey, userId],
  );
  return {
    status: "recorded",
    movement_id: Number(inserted.rows[0]!.movement_id),
    quantity,
    on_hand_before: onHand,
    on_hand: onHand + quantity,
    replayed: false,
  };
}

async function currentOnHand(db: DbClient, orgId: string, productId: number): Promise<number> {
  const { rows } = await db.query<{ on_hand: number }>(
    "select on_hand from stock_levels where org_id = $1 and product_id = $2",
    [orgId, productId],
  );
  return rows[0]?.on_hand ?? 0;
}
