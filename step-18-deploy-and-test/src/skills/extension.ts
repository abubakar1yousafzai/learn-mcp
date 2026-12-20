import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { type SkillSource, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { errorForLog } from "../db/log-error";
import { type Playbook, readPlaybook } from "../playbook/playbook";
import { tenantOf } from "../tenant/context";
import { companyPlaybookSkill } from "./company-playbook";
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
//     that answers it. Every company gets the shared skills, plus its own
//     company-playbook once an admin has saved one.
//   - how results may be cached: "private" with a TTL of 0, for everything.
//     A skills/list answer holds one company's own playbook, so no shared
//     cache may keep it or hand it to someone else, and a playbook an admin
//     just changed must not be served stale.

// The skills this caller may see. Every get and read below is matched
// against this list, so a URI a caller wasn't given reads nothing, even if
// they guess it.
//
// The company comes from the verified token only (readPlaybook reads it
// with tenantOf); nothing a client sends can name another company. All
// companies share one URI for the playbook, skill://stockroom/
// company-playbook/SKILL.md, and each one reads its own content there.
async function skillsFor(ctx: ServerContext): Promise<ServedSkill[]> {
  const shared = await sharedSkills();
  let playbook: Playbook | null;
  try {
    playbook = await readPlaybook(ctx);
  } catch (error) {
    // If the company's database can't be reached, still serve the shared
    // skills: the spec allows a partial list, and a review without the
    // playbook beats no review. Logged without any company data.
    console.error(JSON.stringify({ event: "playbook_skill_error", requestId: tenantOf(ctx).requestId, error: errorForLog(error) }));
    return shared;
  }
  return playbook ? [...shared, await companyPlaybookSkill(playbook)] : shared;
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
