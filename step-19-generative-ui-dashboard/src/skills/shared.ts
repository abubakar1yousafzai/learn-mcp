import { type Skill, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import monthlySalesReview from "./monthly-sales-review/SKILL.md?raw";
import narrativeTemplate from "./monthly-sales-review/references/narrative-template.md?raw";
import salesDashboard from "./sales-dashboard/SKILL.md?raw";
import salesEvents from "./sales-events/SKILL.md?raw";

// Every skill URI this server serves starts with this.
export const SKILLS_BASE_URI = "skill://stockroom/";

// One skill as the server serves it: the entry clients see in skills/list
// and skills/get (frontmatter, and each file's URI, sha256 digest and size),
// and the text of each file by its URI for resources/read. Both are made
// from the same strings in one go, so a file read always matches the digest
// the client was given.
export type ServedSkill = { entry: Skill; files: ReadonlyMap<string, string> };

// Turns a skill's files (paths under its folder) into a ServedSkill.
// skillEntry, from the SDK, checks the rules of the spec (SKILL.md first,
// frontmatter name equal to the folder, size limits) and works out the
// digests; it throws if the skill breaks a rule.
export async function serveSkill(name: string, files: Record<string, string>): Promise<ServedSkill> {
  const entry = await skillEntry(name, files, { baseUri: SKILLS_BASE_URI });
  const byUri = new Map<string, string>();
  for (const [path, text] of Object.entries(files)) byUri.set(`${SKILLS_BASE_URI}${name}/${path}`, text);
  return { entry, files: byUri };
}

// The skills every company gets. Their files live in git next to the tools
// they use (src/skills/<name>/), so a skill changes in the same commit as
// the tools it describes. Their version is git's history plus
// metadata.version in the frontmatter, for people; clients notice a change
// through the digests, because the extension has no version field.
//
// Built from bundled strings on each request: it costs one sha256 over a
// few kilobytes, and keeps nothing in the Worker's memory between requests.
export async function sharedSkills(): Promise<ServedSkill[]> {
  return [
    await serveSkill("monthly-sales-review", {
      "SKILL.md": monthlySalesReview,
      "references/narrative-template.md": narrativeTemplate,
    }),
    // Step 19: which panels and period of show_dashboard fit which question.
    await serveSkill("sales-dashboard", { "SKILL.md": salesDashboard }),
    // Step 15: what to do when order.created or sales.threshold_reached
    // arrives (show the order, offer the month's report as a task).
    await serveSkill("sales-events", { "SKILL.md": salesEvents }),
  ];
}
