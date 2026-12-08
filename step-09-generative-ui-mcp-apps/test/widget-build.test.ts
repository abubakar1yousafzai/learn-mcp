import { describe, expect, it } from "vitest";
// Imported exactly as the Worker will import it: Wrangler's default module
// rules turn a .html file into a string. `npm test` builds the widgets first.
import hello from "../widgets/dist/hello.html";

// The widget build (scripts/build-widgets.ts) must give the Worker pages it
// can serve as ui:// resources: one HTML string each, with everything the
// page needs inside it, because the host's iframe blocks other origins.
describe("the widget build", () => {
  it("gives the Worker each widget as one HTML string", () => {
    expect(typeof hello).toBe("string");
    expect(hello).toMatch(/^<!doctype html>/i);
    expect(hello).toContain('<div id="root"></div>');
  });

  it("inlines the script and styles, so nothing is fetched from elsewhere", () => {
    expect(hello).toMatch(/<script type="module"[^>]*>/);
    expect(hello).toContain("<style");
    expect(hello).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(hello).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
  });
});
