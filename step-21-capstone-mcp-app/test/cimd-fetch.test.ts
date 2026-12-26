import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch";

const CLIENT_ID = "https://chatgpt.com/oauth/client.json";

// Replaces the Worker's global fetch with one that answers `response`, so we
// can see exactly what our transport does with each status.
function serve(response: Response) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the CIMD fetcher refuses redirects", () => {
  it.each([301, 302, 303, 307, 308])("refuses a %i redirect instead of following it", async (status) => {
    serve(new Response(null, { status, headers: { location: "https://evil.example/client.json" } }));
    await expect(fetchClientMetadataResource(CLIENT_ID)).rejects.toThrow(`Refused a ${status} redirect`);
  });

  it("never asks fetch to follow redirects", async () => {
    const spy = serve(new Response("{}", { status: 200 }));
    await fetchClientMetadataResource(CLIENT_ID, { headers: { accept: "application/json" } });
    const init = spy.mock.calls[0]?.[1];
    expect(init?.redirect).toBe("manual");
    // The plugin's headers are kept, and a time limit is always attached.
    expect(new Headers(init?.headers).get("accept")).toBe("application/json");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("the CIMD fetcher lets real answers through", () => {
  it("passes 304 Not Modified through, for the plugin's If-None-Match revalidation", async () => {
    serve(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const response = await fetchClientMetadataResource(CLIENT_ID, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v1"');
  });

  it("passes a 200 document through untouched", async () => {
    const document = JSON.stringify({ client_id: CLIENT_ID, client_name: "ChatGPT" });
    serve(new Response(document, { status: 200, headers: { "content-type": "application/json" } }));
    const response = await fetchClientMetadataResource(CLIENT_ID);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(document);
  });

  it("refuses a plain-HTTP client_id without fetching it", async () => {
    const spy = serve(new Response("{}", { status: 200 }));
    await expect(fetchClientMetadataResource("http://chatgpt.com/oauth/client.json")).rejects.toThrow(/HTTPS/);
    expect(spy).not.toHaveBeenCalled();
  });
});
