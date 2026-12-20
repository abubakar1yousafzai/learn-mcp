// Skill files (src/skills/**/*.md) are imported into the Worker as plain
// strings. A Worker has no filesystem to read them from at run time, so
// each is imported with Vite's `?raw` suffix, which bundles the file's text
// as a string; this tells TypeScript what such an import gives.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
