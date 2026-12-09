import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. We pass a factory (not a server),
// and the handler calls it on every request, so this holds no request data.
// "/mcp" is already the default route; we spell it out so readers see it.
//
// It lives in its own file (not index.ts) so tests can import it.
export const handler = createMcpHandler(createServer, { route: "/mcp" });
