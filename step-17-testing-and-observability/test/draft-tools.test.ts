import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedCompany } from "../db/seed";
import type { Draft } from "../src/schemas/draft";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// The draft order tools through the real /mcp endpoint: the draft lives in
// the user's UserState Durable Object, the order lands in the run's Neon
// branch. Shop has the sample data; other is a second company with one
// product of its own.

let shop: TestUser;
let other: TestUser;
let customerId: number;
let customerName: string;
let products: { product_id: number; name: string; list_price: number }[];
let othersOwnProduct: number;

const call = (name: string, args: Record<string, unknown> = {}) => callTool(shop, name, args);

const orderCount = (orgId: string) =>
  withOwnerDb(async (db) => (await db.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId])).rows[0]!.n);

// The shop user's object, opened the way userStateFor opens it. Only tests
// reach into it directly, to play a submit whose reply was lost.
const shopState = () => env.USER_STATE.getByName(`org:${shop.orgId}:user:${shop.userId}`);
const putDraft = (draft: Draft) => runInDurableObject(shopState(), (_instance, state) => state.storage.kv.put("draft", draft));

beforeAll(async () => {
  shop = await signUpAndGetToken("Dana Draft");
  other = await signUpAndGetToken("Olly Other");
  await withOwnerDb(async (db) => {
    await seedCompany(db, shop.orgId);
    await seedCompany(db, other.orgId);
    const customer = (await db.query("select customer_id, name from customers where org_id = $1 order by customer_id limit 1", [shop.orgId])).rows[0];
    customerId = customer.customer_id;
    customerName = customer.name;
    products = (
      await db.query("select product_id, name, list_price::float8 as list_price from products where org_id = $1 order by product_id limit 2", [shop.orgId])
    ).rows;
    othersOwnProduct = (
      await db.query(
        `insert into products (org_id, category_id, name, list_price)
         select org_id, category_id, 'Other Co Draft Only', 4.50 from categories where org_id = $1 limit 1
         returning product_id`,
        [other.orgId],
      )
    ).rows[0].product_id;
  });
});

beforeEach(async () => {
  await call("clear_draft");
});

describe("building a draft", () => {
  it("starts empty", async () => {
    const result = await call("view_draft");
    expect(result.structuredContent).toEqual({ draft: null });
    // After the step 16 note that marks company data (src/tools/untrusted.ts).
    expect(result.content[0].text).toMatch(/\n\nThe draft order is empty\.$/);
  });

  it("adds products, sums a product added twice, sets the customer, and shows the same draft later", async () => {
    const [a, b] = products;
    await call("add_to_draft", { product_id: a!.product_id, quantity: 2 });
    await call("add_to_draft", { product_id: a!.product_id, quantity: 3, customer_id: customerId });
    const added = await call("add_to_draft", { product_id: b!.product_id, quantity: 1 });
    expect(added.isError, added.content?.[0]?.text).not.toBe(true);

    const draft = added.structuredContent.draft;
    expect(draft).toMatchObject({ customer_id: customerId, customer: customerName, status: "open" });
    expect(draft.items).toEqual([
      { product_id: a!.product_id, product: a!.name, quantity: 5 },
      { product_id: b!.product_id, product: b!.name, quantity: 1 },
    ]);

    // A later call (any chat, any client) sees the same draft.
    expect((await call("view_draft")).structuredContent.draft).toEqual(draft);
  });

  it("refuses a product or customer that isn't the company's, and leaves the draft as it was", async () => {
    await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 1 });
    const before = (await call("view_draft")).structuredContent.draft;

    const theirs = await call("add_to_draft", { product_id: othersOwnProduct, quantity: 1 });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text).toMatch(/not found in your company/);

    const noSuchCustomer = await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 1, customer_id: 2_000_000_000 });
    expect(noSuchCustomer.isError).toBe(true);

    expect((await call("view_draft")).structuredContent.draft).toEqual(before);
  });

  it("refuses to pass 1000 of one product", async () => {
    await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 900 });
    const over = await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 200 });
    expect(over.isError).toBe(true);
    expect(over.content[0].text).toMatch(/1000 per line/);
    expect((await call("view_draft")).structuredContent.draft.items[0].quantity).toBe(900);
  });

  it("clears the draft, and clearing again is harmless", async () => {
    await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 1 });
    const cleared = await call("clear_draft");
    expect(cleared.content[0].text).toBe("The draft order was cleared.");
    expect((await call("view_draft")).structuredContent.draft).toBeNull();
    expect((await call("clear_draft")).content[0].text).toBe("There was no draft order to clear.");
  });
});

describe("submit_draft", () => {
  it("refuses an empty draft and a draft with no customer, and keeps the draft", async () => {
    expect((await call("submit_draft")).isError).toBe(true);

    await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 1 });
    const noCustomer = await call("submit_draft");
    expect(noCustomer.isError).toBe(true);
    expect(noCustomer.content[0].text).toMatch(/no customer/);
    expect((await call("view_draft")).structuredContent.draft.status).toBe("open");
  });

  it("saves the order with create_order's logic, then clears the draft", async () => {
    const [a, b] = products;
    const before = await orderCount(shop.orgId);
    await call("add_to_draft", { product_id: a!.product_id, quantity: 2, customer_id: customerId });
    await call("add_to_draft", { product_id: b!.product_id, quantity: 1 });
    const draftId = (await call("view_draft")).structuredContent.draft.draft_id;

    const result = await call("submit_draft");
    expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    const { order, already_saved } = result.structuredContent;
    expect(already_saved).toBe(false);
    expect(order).toMatchObject({ customer_id: customerId, customer: customerName });
    // Each line charged the list price, as create_order does.
    for (const line of order.lines) {
      expect(line.unit_price).toBe(products.find((p) => p.product_id === line.product_id)!.list_price);
    }
    expect(order.total).toBe(Math.round((2 * a!.list_price + b!.list_price) * 100) / 100);

    expect(await orderCount(shop.orgId)).toBe(before + 1);
    const stored = await withOwnerDb(async (db) =>
      (await db.query("select draft_id from orders where org_id = $1 and order_id = $2", [shop.orgId, order.order_id])).rows[0],
    );
    expect(stored.draft_id).toBe(draftId);
    expect((await call("view_draft")).structuredContent.draft).toBeNull();
  });

  // The reply to a submit can be lost after Neon commits, before the draft is
  // cleared. Played here by putting the submitted draft back, as it was
  // mid-submit. Submitting again must return the same order, not a second one.
  it("never saves one draft twice", async () => {
    await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 4, customer_id: customerId });
    const draft: Draft = (await call("view_draft")).structuredContent.draft;
    const first = (await call("submit_draft")).structuredContent;
    const count = await orderCount(shop.orgId);

    await putDraft({ ...draft, status: "submitting" });
    const again = await call("submit_draft");
    expect(again.isError, again.content?.[0]?.text).not.toBe(true);
    expect(again.structuredContent.already_saved).toBe(true);
    expect(again.structuredContent.order).toEqual(first.order);
    expect(again.content[0].text).toMatch(/already saved/);
    expect(await orderCount(shop.orgId)).toBe(count);
    expect((await call("view_draft")).structuredContent.draft).toBeNull();
  });

  it("can't change a draft while it is being submitted", async () => {
    await call("add_to_draft", { product_id: products[0]!.product_id, quantity: 1, customer_id: customerId });
    const draft: Draft = (await call("view_draft")).structuredContent.draft;
    await putDraft({ ...draft, status: "submitting" });

    const blocked = await call("add_to_draft", { product_id: products[1]!.product_id, quantity: 1 });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toMatch(/being submitted/);
  });

  // A product can go between adding and submitting. Played by putting
  // another company's product into the draft directly: Neon refuses it, no
  // order is saved, and the draft opens again for the user to fix.
  it("keeps the draft, open again, when Neon refuses the order", async () => {
    const before = await orderCount(shop.orgId);
    await putDraft({
      draft_id: crypto.randomUUID(),
      customer_id: customerId,
      customer: customerName,
      items: [{ product_id: othersOwnProduct, product: "gone", quantity: 1 }],
      updated_at: new Date().toISOString(),
      status: "open",
    });

    const refused = await call("submit_draft");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/not found in your company.*The draft is kept/s);
    expect(await orderCount(shop.orgId)).toBe(before);
    expect((await call("view_draft")).structuredContent.draft.status).toBe("open");
  });
});
