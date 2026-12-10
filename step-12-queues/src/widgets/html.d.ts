// The built widgets (widgets/dist/<name>.html, from `npm run build:widgets`)
// are imported into the Worker as plain strings, with Vite's `?raw` suffix
// (an .html import without it would be treated as a page to build); this
// tells TypeScript what such an import gives.
declare module "*.html?raw" {
  const html: string;
  export default html;
}
