// Splits a policy document into passages: one per numbered rule.
//
// A rule is what a person cites and what an answer is checked against, so it
// is the passage (book lesson 19.13). Each passage keeps the line number it
// has in the file, counting the title, the owner line and blank lines, so
// "Discounts, line 6" is the sixth line of discounts.md when you open it.
//
// The format (policies/company-a/discounts.md):
//   # Discounts                  <- title (line 1)
//   Owner: Sales manager         <- anything that isn't a numbered rule is
//                                   context for a person, not a passage
//   1. Sales staff may give ...  <- a passage
//
// Pure TypeScript with no Worker imports: the embed script (Node) and, from
// prompt 6, the add_policy_document tool (Worker) use the same splitter, so a
// document is cut the same way whichever loaded it.

export type Passage = { line: number; content: string };
export type SplitDocument = { title: string | null; passages: Passage[] };

// Limits a passage must respect (the content column allows 2,000 characters).
export const MAX_PASSAGE_CHARS = 2000;

const RULE = /^\s*\d{1,3}[.)]\s+(\S.*)$/;
const TITLE = /^\s*#\s+(\S.*)$/;

export function splitRules(text: string): SplitDocument {
  const lines = text.split(/\r?\n/);
  const title = lines.map((line) => TITLE.exec(line)?.[1]?.trim()).find((found) => found !== undefined) ?? null;
  const passages: Passage[] = [];
  lines.forEach((line, index) => {
    const rule = RULE.exec(line)?.[1]?.trim();
    if (rule !== undefined) passages.push({ line: index + 1, content: rule });
  });
  const tooLong = passages.find((passage) => passage.content.length > MAX_PASSAGE_CHARS);
  if (tooLong) {
    throw new Error(`The rule on line ${tooLong.line} is longer than ${MAX_PASSAGE_CHARS} characters; split it into shorter rules.`);
  }
  return { title, passages };
}
