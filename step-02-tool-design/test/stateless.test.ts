import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Sends one tools/call to greet through the Worker's real fetch handler,
// exactly as a client would over Streamable HTTP. Since 2026-07-28 there is
// no initialize handshake: the version and client details travel with
// every request.
async function callGreet(id: number, name: string): Promise<Response> {
  return exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

// The response may come back as plain JSON or as a one-event SSE stream,
// so read either and return the JSON-RPC message.
async function readMessage(response: Response): Promise<any> { // any: raw JSON-RPC from the wire
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 at once, so requests overlap inside the same Worker.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));
    const messages = await Promise.all(responses.map(readMessage));

    messages.forEach((message, i) => {
      const name = names[i];
      expect(message.error, JSON.stringify(message.error)).toBeUndefined();
      expect(message.id).toBe(i + 1);
      expect(message.result.isError).not.toBe(true);
      expect(message.result.structuredContent.greeting).toContain(name);
      expect(message.result.content[0].text).toContain(name);

      // No other caller's name leaked into this answer.
      for (const other of names) {
        if (other !== name) {
          expect(message.result.structuredContent.greeting).not.toContain(`${other}!`);
        }
      }
    });
  });
});
