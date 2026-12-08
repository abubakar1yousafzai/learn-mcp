import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { type SkillSource, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { SKILLS_BASE_URI, type ServedSkill, sharedSkills } from "./shared";

// Skills over MCP (io.modelcontextprotocol/skills), served with the SDK's
// SkillsExtension. The SDK does the protocol: it declares the capability,
// answers skills/list and skills/get (with ttlMs and cacheScope), checks
// every entry we hand it against the spec, turns an unknown skill into
// -32602, and serves the files through resources/read with a skill://
// resource template.
//
// What this file decides is the policy the SDK can't know:
//   - which skills a caller may see: skillsFor(ctx) below, the only place
//     that answers it. Today every company gets the shared skills; the
//     company's own playbook joins them in this same function.
//   - how results may be cached: "private" with a TTL of 0, for everything.
//     A skills/list answer will hold one company's own playbook, so no
//     shared cache may keep it or hand it to someone else, and a playbook
//     an admin just changed must not be served stale.

// The skills this caller may see. Every get and read below is matched
// against this list, so a URI a caller wasn't given reads nothing, even if
// they guess it.
async function skillsFor(_ctx: ServerContext): Promise<ServedSkill[]> {
  return sharedSkills();
}

const source: SkillSource = {
  // One page holds them all: a handful of skills per caller.
  async list(_params, ctx) {
    return { skills: (await skillsFor(ctx)).map((skill) => skill.entry) };
  },

  async get(uri, ctx) {
    return (await skillsFor(ctx)).find((skill) => skill.entry.uri === uri)?.entry;
  },

  async read(uri, ctx) {
    for (const skill of await skillsFor(ctx)) {
      const text = skill.files.get(uri);
      if (text !== undefined) return { text, mimeType: "text/markdown" };
    }
    return undefined;
  },

  // Each skill's SKILL.md in resources/list too. A client without the
  // extension sees skill:// files as ordinary resources (the spec's
  // fallback), so this is how it can still find them.
  async listResources(ctx) {
    return (await skillsFor(ctx)).map(({ entry }) => ({
      uri: entry.uri,
      name: entry.frontmatter.name,
      description: entry.frontmatter.description,
      mimeType: "text/markdown",
    }));
  },
};

// Created once, when the Worker starts. It holds the source and options
// only, never request data: every call goes to the source with that
// request's context.
const skills = new SkillsExtension({
  source,
  baseUri: SKILLS_BASE_URI,
  cacheHint: { ttlMs: 0, cacheScope: "private" },
  // A broken entry is a bug in our skill files, so fail loudly rather than
  // quietly dropping the skill from the list.
  strict: true,
});

// Adds the skills to a server. createServer calls it for every request's
// new server, before the server is connected.
export function registerSkills(server: McpServer): void {
  skills.attach(server);
}
