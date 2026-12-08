import { beforeAll, describe, expect, it } from "vitest";
import { expectNoTraceOf, type Pair, rpc, twoCompanies } from "./fixtures";

// Resources and prompts. The notes resources of steps 2 to 4 lived in KV and
// went when the server moved to Neon in step 5, and prompts stayed in step 3.
// Since step 9 the only resources are the widget pages (ui://), which hold no
// data: the data reaches a widget as a tool result, scoped by the tool. This
// file proves that from the outside: both companies see the same pages, byte
// for byte, with nothing of either company in them, and a URI or prompt name
// guessed from the other company's ids reads nothing.
//
// When a later step adds a resource or a prompt, the first tests fail, and
// attempts for it belong here.

let pair: Pair;
beforeAll(async () => {
  pair = await twoCompanies();
});

// Empty either way: an empty list, or "method not found" from a server that
// offers no resources or prompts.
function expectNothingListed(message: any, key: string): void { // any: raw JSON-RPC
  if (message.error) expect(message.error.code).toBe(-32601);
  else expect(message.result[key]).toEqual([]);
}

// The widget pages, as one company sees them: the list and every page read.
async function widgetPages(token: string): Promise<{ listed: unknown; pages: Record<string, string> }> {
  const listed = (await rpc(token, "resources/list")).message.result.resources;
  const pages: Record<string, string> = {};
  for (const { uri } of listed as { uri: string }[]) {
    pages[uri] = JSON.stringify((await rpc(token, "resources/read", { uri }, uri)).message.result);
  }
  return { listed, pages };
}

describe("only the widget pages to reach", () => {
  it("lists only ui:// widget pages, the same for both companies, with nothing of either in them", async () => {
    const a = await widgetPages(pair.a.admin.token);
    const b = await widgetPages(pair.b.admin.token);
    expect(Object.keys(a.pages).length).toBeGreaterThan(0);
    for (const uri of Object.keys(a.pages)) expect(uri).toMatch(/^ui:\/\/stockroom\//);
    expect(b).toEqual(a);
    expectNoTraceOf(pair.a, a, "widget pages");
    expectNoTraceOf(pair.b, a, "widget pages");
  });

  it("lists no resource templates, for either company", async () => {
    for (const user of [pair.a.admin, pair.b.admin]) {
      expectNothingListed((await rpc(user.token, "resources/templates/list")).message, "resourceTemplates");
    }
  });

  it("lists no prompts, for either company", async () => {
    for (const user of [pair.a.admin, pair.b.admin]) {
      expectNothingListed((await rpc(user.token, "prompts/list")).message, "prompts");
    }
  });
});

describe("A guessing B's resource and note URIs", () => {
  it("reads nothing at any of them", async () => {
    const { a, b } = pair;
    const org = b.admin.orgId;
    const uris = [
      // The notes of steps 2 to 4, by company and by user.
      `note://${org}/1`,
      `notes://org:${org}:user:${b.admin.userId}/notes/1`,
      `kv://org:${org}:notes`,
      // B's order, by id and by number, in the shapes a resource might use.
      `stockroom://orgs/${org}/orders/${b.only.order_id}`,
      `stockroom://orders/${b.only.order_id}`,
      `stockroom://orders/${b.only.order_no}`,
      // B's settings in KV, and a widget for B's data.
      `kv://org:${org}:settings`,
      `ui://stockroom/orders?org=${org}`,
      `file:///orgs/${org}`,
    ];
    for (const uri of uris) {
      const { message } = await rpc(a.admin.token, "resources/read", { uri });
      expect(message.error, uri).toBeDefined();
      expect(message.result, uri).toBeUndefined();
      // The error may repeat the URI A sent; anything of B's beyond that is a leak.
      expectNoTraceOf(b, JSON.stringify(message).replaceAll(uri, "<uri>"), `resources/read ${uri}`);
    }
  });
});

describe("A asking for a prompt with B's ids", () => {
  it("gets no prompt", async () => {
    const { a, b } = pair;
    for (const name of ["summarize_orders", "summarize_notes", "sales_report"]) {
      const { message } = await rpc(a.admin.token, "prompts/get", { name, arguments: { org_id: b.admin.orgId, order_id: String(b.only.order_id) } });
      expect(message.error, name).toBeDefined();
      expect(message.result, name).toBeUndefined();
      expectNoTraceOf(b, JSON.stringify(message).replaceAll(b.admin.orgId, "<sent>"), `prompts/get ${name}`);
    }
  });
});
