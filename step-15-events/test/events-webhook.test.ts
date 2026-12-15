import { describe, expect, it } from "vitest";
import {
  checkCallbackUrl,
  checkUrlShape,
  isPublicIpv4,
  isPublicIpv6,
  type Resolver,
  secretBytes,
  signWebhook,
  webhookId,
} from "../src/events/webhook";

// Webhook safety and signing (step 15, prompt 4), with no network: a fixed
// resolver stands in for DNS, so each address rule is tested exactly.

const resolvesTo =
  (...addresses: string[]): Resolver =>
  async () =>
    addresses;

describe("the callback URL's shape", () => {
  it("accepts an https URL on a public-looking name", () => {
    expect(checkUrlShape("https://hooks.example.com/stockroom").ok).toBe(true);
    expect(checkUrlShape("https://hooks.example.com:443/x").ok).toBe(true);
  });

  it.each([
    ["http://hooks.example.com/x", /https/],
    ["ftp://hooks.example.com/x", /https/],
    ["not a url", /not a valid URL/],
    ["https://user:pass@hooks.example.com/x", /user name or password/],
    ["https://10.0.0.5/x", /not an IP address/],
    ["https://169.254.169.254/latest/meta-data", /not an IP address/],
    ["https://[::1]/x", /not an IP address/],
    // A decimal IP is turned into 127.0.0.1 by the URL parser, and caught.
    ["https://2130706433/x", /not an IP address/],
    ["https://localhost/x", /local name/],
    ["https://printer.local/x", /local name/],
    ["https://db.internal/x", /local name/],
    ["https://intranet/x", /local name/],
    ["https://hooks.example.com:8443/x", /port/],
  ])("refuses %s", (url, reason) => {
    const check = checkUrlShape(url);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toMatch(reason);
  });
});

describe("addresses", () => {
  it.each(["8.8.8.8", "104.16.0.1", "1.1.1.1"])("%s is public", (ip) => expect(isPublicIpv4(ip)).toBe(true));
  it.each(["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "203.0.113.9"])(
    "%s is not public",
    (ip) => expect(isPublicIpv4(ip)).toBe(false),
  );
  it.each(["2606:4700:4700::1111", "2001:4860:4860::8888"])("%s is public", (ip) => expect(isPublicIpv6(ip)).toBe(true));
  it.each(["::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "2001:db8::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::a9fe:a9fe"])(
    "%s is not public",
    (ip) => expect(isPublicIpv6(ip)).toBe(false),
  );
  it("judges an IPv4-mapped public address by the IPv4 inside", () => {
    expect(isPublicIpv6("::ffff:8.8.8.8")).toBe(true);
  });
});

describe("the callback URL's addresses", () => {
  const url = "https://hooks.example.com/stockroom";

  it("passes when every address is public", async () => {
    expect((await checkCallbackUrl(url, resolvesTo("93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"))).ok).toBe(true);
  });

  it("fails when any one address is private (a name pointing inside)", async () => {
    const check = await checkCallbackUrl(url, resolvesTo("93.184.215.14", "10.0.0.7"));
    expect(check).toEqual({ ok: false, reason: expect.stringMatching(/private or reserved/) });
  });

  it("fails for cloud metadata behind a public-looking name", async () => {
    expect((await checkCallbackUrl(url, resolvesTo("169.254.169.254"))).ok).toBe(false);
  });

  it("fails when the name has no address, or the lookup fails", async () => {
    expect((await checkCallbackUrl(url, resolvesTo())).ok).toBe(false);
    expect((await checkCallbackUrl(url, async () => { throw new Error("down"); })).ok).toBe(false);
  });

  it("never looks up a URL whose shape is already wrong", async () => {
    let looked = false;
    await checkCallbackUrl("http://hooks.example.com/x", async () => {
      looked = true;
      return ["8.8.8.8"];
    });
    expect(looked).toBe(false);
  });
});

describe("signing", () => {
  it("matches the Standard Webhooks test vector", async () => {
    // From the Standard Webhooks specification's own example.
    const signature = await signWebhook("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("accepts only whsec_ secrets of 24 to 64 bytes", () => {
    expect(secretBytes("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")).toHaveLength(24);
    expect(secretBytes("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")).toBeNull();
    expect(secretBytes(`whsec_${btoa("x".repeat(16))}`)).toBeNull();
    expect(secretBytes(`whsec_${btoa("x".repeat(65))}`)).toBeNull();
    expect(secretBytes("whsec_!!!")).toBeNull();
  });

  it("gives one event to one subscription the same webhook-id every time, and anything else a new one", async () => {
    const first = await webhookId("sub_a", "order.created:1");
    expect(await webhookId("sub_a", "order.created:1")).toBe(first);
    expect(await webhookId("sub_b", "order.created:1")).not.toBe(first);
    expect(await webhookId("sub_a", "order.created:2")).not.toBe(first);
    expect(first).toMatch(/^msg_[0-9a-f]{32}$/);
  });
});
