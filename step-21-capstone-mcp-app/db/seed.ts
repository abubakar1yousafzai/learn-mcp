import type { ClientBase } from "pg";
import { toPgVector } from "../src/ai/vectors.ts";
import { catalogText } from "../src/inventory/products.ts";
import { splitRules } from "../src/inventory/rules.ts";
import { SAMPLE_DATA, type SampleSet } from "./sample-data.ts";

// Gives one company a sample set (db/sample-data.ts): suppliers, products
// with their catalog embeddings, opening stock, purchase orders in each
// status, and its return rules with their passage embeddings. Used by
// `npm run db:seed` (scripts/seed.ts) and by the tests. Runs as the owner,
// in Node or in the Workers runtime.
//
// Row-level security is forced on every table, so this sets the company for
// its transaction the same way the Worker does, instead of relying on the
// owner's BYPASSRLS: a row in another company's name would be refused.
// All of it or none of it, in one transaction. A company that already has
// suppliers is left alone, so running it twice adds nothing.

export type SeedEmbedder = { model: string; embed: (texts: string[]) => Promise<number[][]> };

export type SeedReport = { seeded: boolean; suppliers: number; products: number; orders: number; rules: number };

export async function seedCompany(db: ClientBase, orgId: string, set: SampleSet, embedder: SeedEmbedder, seededBy = "seed"): Promise<SeedReport> {
  // Better Auth ids are short strings of letters, digits, _ and -.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error(`"${orgId}" is not a company id.`);
  const data = SAMPLE_DATA[set];
  const rules = splitRules(data.rules.text);

  // Embeddings first, so no network call holds the transaction open.
  const productVectors = await embedder.embed(data.products.map(catalogText));
  const ruleVectors = await embedder.embed(rules.passages.map((p) => p.content));

  await db.query("begin");
  try {
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const existing = await db.query("select 1 from suppliers where org_id = $1 limit 1", [orgId]);
    if ((existing.rowCount ?? 0) > 0) {
      await db.query("rollback");
      return { seeded: false, suppliers: 0, products: 0, orders: 0, rules: 0 };
    }

    const supplierIds = new Map<string, number>();
    for (const s of data.suppliers) {
      const { rows } = await db.query<{ supplier_id: number }>(
        `insert into suppliers (org_id, name, contact_email, lead_time_days, note, updated_by)
         values ($1, $2, $3, $4, $5, $6) returning supplier_id`,
        [orgId, s.name, s.contact_email, s.lead_time_days, s.note, seededBy],
      );
      supplierIds.set(s.key, rows[0]!.supplier_id);
    }

    const productIds = new Map<string, { id: number; cost: number }>();
    for (const [index, p] of data.products.entries()) {
      const { rows } = await db.query<{ product_id: number }>(
        `insert into products (org_id, sku, name, description, unit, unit_cost_cents, reorder_point, reorder_quantity,
                               supplier_id, description_embedding, description_model, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::vector, $11, $12) returning product_id`,
        [
          orgId, p.sku, p.name, p.description, p.unit, p.unit_cost_cents, p.reorder_point, p.reorder_quantity,
          supplierIds.get(p.supplier), toPgVector(productVectors[index]!), embedder.model, seededBy,
        ],
      );
      productIds.set(p.sku, { id: rows[0]!.product_id, cost: p.unit_cost_cents });
      await db.query(
        `insert into stock_movements (org_id, product_id, quantity, kind, reason, created_by)
         values ($1, $2, $3, 'receipt', 'opening stock', $4)`,
        [orgId, rows[0]!.product_id, p.opening_stock, seededBy],
      );
    }

    for (const [index, o] of data.orders.entries()) {
      const decided = o.status !== "submitted";
      const received = o.status === "received";
      const { rows } = await db.query<{ purchase_order_id: number }>(
        `insert into purchase_orders (org_id, po_number, supplier_id, status, note, expected_date, created_by, created_at,
                                      decided_by, decided_at, received_by, received_at)
         values ($1, $2, $3, $4, $5, current_date + $6::integer, $7, now() - make_interval(days => $8),
                 case when $9 then $7 end, case when $9 then now() - make_interval(days => $8) + interval '1 hour' end,
                 case when $10 then $7 end, case when $10 then now() - make_interval(days => $8) + interval '5 days' end)
         returning purchase_order_id`,
        [orgId, index + 1, supplierIds.get(o.supplier), o.status, o.note, o.due_in_days, seededBy, o.days_ago, decided, received],
      );
      const id = rows[0]!.purchase_order_id;
      for (const l of o.lines) {
        const product = productIds.get(l.sku)!;
        await db.query(
          `insert into purchase_order_lines (org_id, purchase_order_id, product_id, quantity, unit_cost_cents)
           values ($1, $2, $3, $4, $5)`,
          [orgId, id, product.id, l.quantity, product.cost],
        );
        if (received) {
          await db.query(
            `insert into stock_movements (org_id, product_id, quantity, kind, reason, purchase_order_id, created_by)
             values ($1, $2, $3, 'receipt', $4, $5, $6)`,
            [orgId, product.id, l.quantity, `delivery for PO-${index + 1}`, id, seededBy],
          );
        }
      }
    }

    await db.query(
      "insert into rule_documents (org_id, document_id, title, updated_by) values ($1, $2, $3, $4)",
      [orgId, data.rules.document_id, rules.title ?? data.rules.document_id, seededBy],
    );
    for (const [index, p] of rules.passages.entries()) {
      await db.query(
        `insert into rule_passages (org_id, document_id, first_line, last_line, content, embedding, embedding_model)
         values ($1, $2, $3, $4, $5, $6::vector, $7)`,
        [orgId, data.rules.document_id, p.first_line, p.last_line, p.content, toPgVector(ruleVectors[index]!), embedder.model],
      );
    }

    await db.query("commit");
    return { seeded: true, suppliers: data.suppliers.length, products: data.products.length, orders: data.orders.length, rules: rules.passages.length };
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  }
}
