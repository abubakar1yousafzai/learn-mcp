import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE } from "./auth-helpers";

describe("sign-in, company and consent pages", () => {
  it.each(["/sign-in", "/select-company", "/consent"])("%s runs only its own nonce'd script and can't be framed", async (path) => {
    const response = await exports.default.fetch(`${BASE}${path}`);
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");

    // Every <script> on the page carries this response's nonce.
    const html = await response.text();
    const scripts = html.match(/<script[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
  });

  it("uses a different nonce for every response", async () => {
    const nonceOf = async () =>
      /'nonce-([^']+)'/.exec((await exports.default.fetch(`${BASE}/consent`)).headers.get("content-security-policy") ?? "")?.[1];
    expect(await nonceOf()).not.toBe(await nonceOf());
  });

  it("answers HEAD as well as GET", async () => {
    const response = await exports.default.fetch(`${BASE}/consent`, { method: "HEAD" });
    expect(response.status).toBe(200);
  });

  it("shows where the code goes back to, and flags self-registered apps", async () => {
    const html = await (await exports.default.fetch(`${BASE}/consent`)).text();
    expect(html).toContain('id="return-to"');
    expect(html).toContain('id="unverified"');
  });
});
