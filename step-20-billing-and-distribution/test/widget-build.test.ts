import { describe, expect, it } from "vitest";
// Imported exactly as the Worker will import it: Wrangler's default module
// rules turn a .html file into a string. `npm test` builds the widgets first.
import dashboard from "../widgets/dist/dashboard.html?raw";
import orderForm from "../widgets/dist/order-form.html?raw";
import ordersTable from "../widgets/dist/orders-table.html?raw";
import salesChart from "../widgets/dist/sales-chart.html?raw";
import taskStatus from "../widgets/dist/task-status.html?raw";
import plan from "../widgets/dist/plan.html?raw";

const PAGES = { ordersTable, salesChart, orderForm, taskStatus, dashboard, plan };

// The widget build (scripts/build-widgets.ts) must give the Worker pages it
// can serve as ui:// resources: one HTML string each, with everything the
// page needs inside it, because the host's iframe blocks other origins.
describe("the widget build", () => {
  it.each(Object.entries(PAGES))("gives the Worker %s as one HTML string", (_, page) => {
    expect(typeof page).toBe("string");
    expect(page).toMatch(/^<!doctype html>/i);
    expect(page).toContain('<div id="root"></div>');
  });

  it.each(Object.entries(PAGES))("inlines %s's script and styles, so nothing is fetched from elsewhere", (_, page) => {
    expect(page).toMatch(/<script type="module"[^>]*>/);
    expect(page).toContain("<style");
    expect(page).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(page).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
  });

  it("keeps the server's SQL and tenant code out of the pages", () => {
    for (const page of Object.values(PAGES)) expect(page).not.toMatch(/set_config|org_id|from customers/);
  });
});
