// npm run build:widgets
//
// Builds every widget in widgets/src/<name>/ into ONE self-contained HTML
// file, widgets/dist/<name>.html, with its JavaScript and CSS inlined. The
// Worker imports those files as text (src/widgets/html.d.ts) and serves each
// one as a ui:// resource.
//
// Why one file with everything inside: the host renders a widget in a
// sandboxed iframe whose Content Security Policy blocks scripts and styles
// from other origins, including CDNs. A widget that loads React from a CDN
// renders blank. So React, the MCP Apps runtime and our code all go inside
// the HTML.
//
// `npm run dev`, `npm test` and `npm run deploy` run this first, because the
// Worker can't be bundled without the HTML files.

import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const root = resolve(import.meta.dirname, "../widgets");
const srcDir = join(root, "src");
const distDir = join(root, "dist");

// A widget is any folder in widgets/src with an index.html. "shared" holds
// code the widgets import, so it is not a widget itself.
async function widgetNames(): Promise<string[]> {
  const entries = await readdir(srcDir, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "shared") continue;
    const html = join(srcDir, entry.name, "index.html");
    if (await stat(html).then(() => true, () => false)) names.push(entry.name);
  }
  return names.sort();
}

// Fails the build if anything would still be fetched from outside the file:
// a <script src>, a stylesheet <link>, or a module import of a URL.
function assertSelfContained(name: string, html: string): void {
  const outside = [
    /<script[^>]*\ssrc=/i,
    /<link[^>]*rel=["']?stylesheet/i,
    /\bimport\s*\(?\s*["']https?:/i,
  ].find((pattern) => pattern.test(html));
  if (outside) throw new Error(`${name}.html is not self-contained: it matches ${outside}`);
}

async function buildWidget(name: string): Promise<number> {
  // Each widget gets its own build: a single-file bundle needs exactly one
  // entry, so everything it uses is inlined into that one page.
  const outDir = join(distDir, `.build-${name}`);
  await build({
    configFile: false,
    root: join(srcDir, name),
    base: "./",
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    resolve: {
      // The MCP Apps runtime imports "zod/v4" and our schemas import "zod".
      // Both are Zod 4; pointing them at one entry keeps a single copy in
      // the bundle (the Worker does the same in vite.config.mts).
      alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
    },
    build: {
      outDir,
      emptyOutDir: true,
      // Hosts are current browsers; no need to downlevel modern syntax.
      target: "es2022",
    },
  });

  const html = await readFile(join(outDir, "index.html"), "utf8");
  assertSelfContained(name, html);
  await rename(join(outDir, "index.html"), join(distDir, `${name}.html`));
  await rm(outDir, { recursive: true, force: true });
  return Buffer.byteLength(html);
}

const names = await widgetNames();

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
// Stockroom Inventory's widgets come in instruction 5. Until then there are
// none, and the Worker serves no ui:// resource (src/widgets/resources.ts).
if (names.length === 0) console.log(`No widgets in ${srcDir} yet (each needs <name>/index.html).`);
for (const name of names) {
  const bytes = await buildWidget(name);
  console.log(`widgets/dist/${name}.html  ${(bytes / 1024).toFixed(1)} KB`);
}
