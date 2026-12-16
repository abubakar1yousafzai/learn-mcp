import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Builds the Worker for `cf dev`, `cf build` and `cf deploy`. The Cloudflare
// plugin reads cloudflare.config.ts. (The widgets have their own build,
// scripts/build-widgets.ts, which ignores this file.)
export default defineConfig({
  resolve: {
    // Some packages import Zod as "zod/v4" (the MCP client, via agents) and
    // others as "zod" (Better Auth). Bundled side by side, the two entry
    // points can initialise in the wrong order and the Worker fails at
    // startup with "ZodLazy is not a constructor". Pointing both at the one
    // "zod" entry gives the bundle a single Zod. Zod 4's "zod" and "zod/v4"
    // are the same API, so nothing changes for the code.
    alias: { "zod/v4": "zod" },
  },
  plugins: [cloudflare()],
});
