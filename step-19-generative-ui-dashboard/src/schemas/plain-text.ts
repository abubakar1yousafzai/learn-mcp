// One line of plain text: no control characters (line breaks, tabs, NUL)
// and no invisible format characters (zero-width spaces, right-to-left
// overrides). Step 16 uses it for text people type that later reaches the
// model or a screen: display names, company names, search questions, policy
// titles. A line break could start what looks like a new block of
// instructions, and invisible characters can hide text from the person who
// reads it while the model still sees it.
//
// \p{Cc} is the control characters, \p{Cf} the invisible format characters.
// Used in a refine, never a Zod .regex(): a .regex() becomes a "pattern" in a
// tool's JSON Schema, and some clients' regex engines (Python's, in
// ChatGPT's connector) have no \p{...} classes and refuse the whole tool
// list (see src/tools/update-company-playbook.ts).
//
// No imports: src/auth/create-auth.ts uses it, and the Better Auth CLI loads
// that file outside the Worker.
export const PLAIN_LINE = /^[^\p{Cc}\p{Cf}]*$/u;

export const isPlainLine = (text: string): boolean => PLAIN_LINE.test(text);

// Text of several lines (a policy document): line breaks and tabs are fine,
// other control characters and invisible format characters are not.
const PLAIN_TEXT = /^[^\p{Cf}\x00-\x08\x0B\x0C\x0E-\x1F\x7F]*$/u;

export const isPlainText = (text: string): boolean => PLAIN_TEXT.test(text);

// Display names and company names: what Stockroom accepts.
export const NAME_MAX_CHARS = 80;
