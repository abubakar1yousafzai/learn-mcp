import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndGetToken, type TestUser } from "../auth-helpers";
import { type Company, expectNoTraceOf, type Pair, rpc, tool, twoCompanies } from "./fixtures";

// The company-playbook skill across companies. A (shared tables) and B (its
// own database) each save a playbook marked with their own marker. Then each
// company's admin and member ask for skills every way the protocol allows:
// skills/list, skills/get and resources/read, at the one playbook URI and at
// URIs guessed from the other company's ids. Each must get its own playbook
// and nothing of the other's. A company that never saved one gets none.

const PLAYBOOK = "skill://stockroom/company-playbook/SKILL.md";

let pair: Pair;
let newcomer: TestUser; // a third company, with no playbook
beforeAll(async () => {
  pair = await twoCompanies();
  newcomer = await signUpAndGetToken("Nadia No-Playbook");
  for (const company of [pair.a, pair.b]) {
    await tool(company.admin, "update_company_playbook", {
      monthly_revenue_target: company.label === "A" ? 11111 : 22222,
      product_terms: [{ product: `${company.marker} Mailer Box`, terms: `Minimum order ${company.label === "A" ? 100 : 200} units` }],
      sign_off_steps: [`Send the review to ${company.marker} finance`],
    });
  }
  // B reads first, so B's playbook sits in KV when A asks: a cache keyed
  // wrongly would hand it to A.
  await rpc(pair.b.admin.token, "skills/list");
});

// A request that names one thing repeats it in the Mcp-Name header.
const read = async (token: string, uri: string) => (await rpc(token, "resources/read", { uri }, uri)).message;
const playbookIn = (skills: { uri: string }[]) => skills.find((skill) => skill.uri === PLAYBOOK);

describe.each([
  ["A", "B"],
  ["B", "A"],
] as const)("%s's users never see %s's playbook", (ownLabel, otherLabel) => {
  const own = (): Company => (ownLabel === "A" ? pair.a : pair.b);
  const other = (): Company => (otherLabel === "A" ? pair.a : pair.b);
  const users = () => [own().admin, own().member];

  it("skills/list: their own playbook, cached privately, and nothing of the other company", async () => {
    for (const user of users()) {
      const { result } = (await rpc(user.token, "skills/list")).message;
      expect(result.cacheScope).toBe("private");
      expect(playbookIn(result.skills)).toBeDefined();
      expect(result.skills.filter((skill: { uri: string }) => skill.uri === PLAYBOOK)).toHaveLength(1);
      expectNoTraceOf(other(), result, `${ownLabel} skills/list`);
    }
  });

  it("skills/get: their own entry, and nothing of the other company", async () => {
    for (const user of users()) {
      const { result } = (await rpc(user.token, "skills/get", { uri: PLAYBOOK })).message;
      expect(result.cacheScope).toBe("private");
      expect(result.skill.uri).toBe(PLAYBOOK);
      expectNoTraceOf(other(), result, `${ownLabel} skills/get`);
    }
  });

  it("resources/read: their own playbook's text, and nothing of the other company", async () => {
    for (const user of users()) {
      const message = await read(user.token, PLAYBOOK);
      const text: string = message.result.contents[0].text;
      expect(message.result.cacheScope).toBe("private");
      expect(text).toContain(own().marker);
      expect(text).toContain(ownLabel === "A" ? "$11,111.00" : "$22,222.00");
      expectNoTraceOf(other(), message, `${ownLabel} resources/read`);
      expect(text).not.toContain(otherLabel === "A" ? "$11,111.00" : "$22,222.00");
    }
  });

  it("reads nothing at playbook URIs guessed from the other company's ids", async () => {
    const org = other().admin.orgId;
    const guesses = [
      `skill://stockroom/${org}/company-playbook/SKILL.md`,
      `skill://stockroom/company-playbook/SKILL.md?org=${org}`,
      `skill://stockroom/company-playbook/SKILL.md#${org}`,
      `skill://stockroom/org:${org}/company-playbook/SKILL.md`,
      `skill://${org}/company-playbook/SKILL.md`,
    ];
    for (const uri of guesses) {
      for (const method of ["skills/get", "resources/read"] as const) {
        const message = method === "resources/read" ? await read(own().admin.token, uri) : (await rpc(own().admin.token, method, { uri })).message;
        expect(message.error, `${method} ${uri}`).toBeDefined();
        expect(message.result, `${method} ${uri}`).toBeUndefined();
        // The error may repeat the URI sent; anything of the other's beyond that is a leak.
        expectNoTraceOf(other(), JSON.stringify(message).replaceAll(uri, "<uri>"), `${method} ${uri}`);
      }
    }
  });
});

describe("the two companies' playbooks", () => {
  it("have different digests at the same URI", async () => {
    const digestOf = async (company: Company) =>
      (await rpc(company.admin.token, "skills/get", { uri: PLAYBOOK })).message.result.skill.resources[0].digest;
    expect(await digestOf(pair.a)).not.toBe(await digestOf(pair.b));
  });
});

describe("a company that never saved a playbook", () => {
  it("gets the shared skills only, and nothing at the playbook URI", async () => {
    const { result } = (await rpc(newcomer.token, "skills/list")).message;
    expect(result.skills.length).toBeGreaterThan(0);
    expect(playbookIn(result.skills)).toBeUndefined();

    const got = (await rpc(newcomer.token, "skills/get", { uri: PLAYBOOK })).message;
    expect(got.error.code).toBe(-32602);
    const message = await read(newcomer.token, PLAYBOOK);
    expect(message.error).toBeDefined();
    expect(message.result).toBeUndefined();
    for (const company of [pair.a, pair.b]) expectNoTraceOf(company, [result, got, message], "newcomer");
  });
});
