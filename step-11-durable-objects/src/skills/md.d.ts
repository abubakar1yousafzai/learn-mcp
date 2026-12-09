// Skill files (src/skills/**/*.md) are imported into the Worker as plain
// strings. A Worker has no filesystem to read them from at run time, so the
// "Text" rule for **/*.md in wrangler.jsonc bundles each one as a string
// module; this tells TypeScript what such an import gives.
declare module "*.md" {
  const text: string;
  export default text;
}
