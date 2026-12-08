// The built widgets (widgets/dist/<name>.html, from `npm run build:widgets`)
// are imported into the Worker as plain strings. Wrangler's default module
// rules load any imported .html file as text, so no extra config is needed;
// this tells TypeScript what such an import gives.
declare module "*.html" {
  const html: string;
  export default html;
}
