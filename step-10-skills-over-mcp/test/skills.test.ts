import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { rpc } from "./tenancy/fixtures";

// Skills over MCP, from the outside, as a host sees it:
// - the server declares the extension;
// - skills/list and skills/get give a valid entry for the shared skill, and
//   say results may only be cached privately;
// - every file in an entry reads back through resources/read with exactly
//   the size and sha256 digest the entry promised (a host refuses a file
//   that doesn't match);
// - the skill only names tools the server really has.

const EXTENSION = "io.modelcontextprotocol/skills";
const REVIEW = "skill://stockroom/monthly-sales-review/SKILL.md";

let user: TestUser;
beforeAll(async () => {
  user = await signUpAndGetToken("Sam Skills");
});

// A request that names one thing repeats it in the Mcp-Name header: the
// tool for tools/call, the URI for resources/read.
const call = async (method: string, params: Record<string, unknown> = {}) =>
  (await rpc(user.token, method, params, typeof params.uri === "string" && method === "resources/read" ? params.uri : undefined)).message;

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

describe("the skills extension", () => {
  it("is declared in the server's capabilities", async () => {
    const message = await call("server/discover");
    expect(message.result.capabilities.extensions?.[EXTENSION]).toEqual({});
    expect(message.result.capabilities.resources).toBeDefined();
  });

  it("lists the shared monthly-sales-review skill, cached privately and never for long", async () => {
    const { result } = await call("skills/list");
    expect(result.cacheScope).toBe("private");
    expect(result.ttlMs).toBe(0);
    const review = result.skills.find((skill: any) => skill.uri === REVIEW);
    expect(review).toBeDefined();
    expect(review.frontmatter.name).toBe("monthly-sales-review");
    expect(review.frontmatter.description).toMatch(/monthly sales review/i);
    expect(review.frontmatter.description.length).toBeLessThanOrEqual(1024);
    expect(review.frontmatter.metadata).toEqual({ version: "1.0.0" });
    expect(review.resources.map((file: any) => file.uri).sort()).toEqual([
      REVIEW,
      "skill://stockroom/monthly-sales-review/references/narrative-template.md",
    ]);
  });

  it("gives the same entry through skills/get, and -32602 for a skill it doesn't serve", async () => {
    const listed = (await call("skills/list")).result.skills.find((skill: any) => skill.uri === REVIEW);
    const got = await call("skills/get", { uri: REVIEW });
    expect(got.result.skill).toEqual(listed);
    expect(got.result.cacheScope).toBe("private");

    const missing = await call("skills/get", { uri: "skill://stockroom/no-such-skill/SKILL.md" });
    expect(missing.error.code).toBe(-32602);
  });

  it("serves every file with exactly the size and digest its entry promised", async () => {
    const entry = (await call("skills/get", { uri: REVIEW })).result.skill;
    for (const file of entry.resources) {
      const read = await call("resources/read", { uri: file.uri });
      const [content] = read.result.contents;
      expect(content.uri).toBe(file.uri);
      expect(content.mimeType).toBe("text/markdown");
      expect(new TextEncoder().encode(content.text).byteLength, file.uri).toBe(file.size);
      expect(await sha256(content.text), file.uri).toBe(file.digest);
      expect(read.result.cacheScope).toBe("private");
    }
  });

  it("reads nothing at a skill URI it doesn't serve", async () => {
    const read = await call("resources/read", { uri: "skill://stockroom/monthly-sales-review/secrets.md" });
    expect(read.error).toBeDefined();
    expect(read.result).toBeUndefined();
  });

  it("lists each SKILL.md as a resource, for clients without the extension", async () => {
    const resources = (await call("resources/list")).result.resources;
    expect(resources).toContainEqual(expect.objectContaining({ uri: REVIEW, name: "monthly-sales-review", mimeType: "text/markdown" }));
  });

  it("starts SKILL.md with its frontmatter, and names only tools the server has", async () => {
    const text: string = (await call("resources/read", { uri: REVIEW })).result.contents[0].text;
    expect(text.startsWith("---\nname: monthly-sales-review\n")).toBe(true);

    // Every `snake_case` name in backticks that looks like a tool must be a
    // real tool, so renaming a tool without updating the skill fails here.
    const tools = new Set((await call("tools/list")).result.tools.map((tool: any) => tool.name));
    const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]!);
    const notTools = new Set(["group_by", "sales_threshold", "next_cursor"]); // argument and field names
    const toolNames = named.filter((name) => !notTools.has(name));
    expect(toolNames).toEqual(expect.arrayContaining(["get_sales_summary", "list_orders", "get_company_settings"]));
    for (const name of toolNames) expect(tools.has(name), `${name} is named in the skill but is not a tool`).toBe(true);
  });
});
