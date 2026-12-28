/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

// Every page the widget build made, read exactly as the Worker reads it (a
// .html file becomes a string). `npm test` builds the widgets first.
// Each widget added later is checked here without a change to this file.
const PAGES = import.meta.glob<string>("../widgets/dist/*.html", { query: "?raw", import: "default", eager: true });

// The widget build (scripts/build-widgets.ts) must give the Worker pages it
// can serve as ui:// resources: one HTML string each, with everything the
// page needs inside it, because the host's iframe blocks other origins.
describe("the widget build", () => {
  const pages = Object.entries(PAGES);

  it.skipIf(pages.length === 0).each(pages)("gives the Worker %s as one HTML string", (_, page) => {
    expect(typeof page).toBe("string");
    expect(page).toMatch(/^<!doctype html>/i);
    expect(page).toContain('<div id="root"></div>');
  });

  it.skipIf(pages.length === 0).each(pages)("inlines %s's script and styles, so nothing is fetched from elsewhere", (_, page) => {
    expect(page).toMatch(/<script type="module"[^>]*>/);
    expect(page).toContain("<style");
    expect(page).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(page).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
  });

  it("keeps the server's SQL and tenant code out of the pages", () => {
    for (const page of Object.values(PAGES)) expect(page).not.toMatch(/set_config|org_id|from products/);
  });

  // A manager's decision needs the user to type a confirmation, which only
  // the tool's own call can ask for. So no widget calls a decision tool
  // itself: the purchase-order card sends "Approve PO-12" to the chat instead
  // (SECURITY.md, R11).
  it("never calls a manager's decision tool from a page", () => {
    for (const page of Object.values(PAGES)) expect(page).not.toMatch(/(approve|reject|cancel)_purchase_order/);
  });
});
