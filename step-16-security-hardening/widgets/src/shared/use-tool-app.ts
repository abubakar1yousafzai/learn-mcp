// The connection every widget needs, in one hook: connect to the host, hear
// about the tool call this widget belongs to, and follow the host's look.
//
// Standard MCP Apps (@modelcontextprotocol/ext-apps) only. Nothing here is
// specific to Claude or ChatGPT, so the same widget runs in both.

import type { App, AppEventMap, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

export type ToolResult = AppEventMap["toolresult"];

export type ToolApp = {
  app: App | null;
  /** Connected to the host, so callServerTool and the rest can be used. */
  isConnected: boolean;
  /** Could not connect at all (for example, opened outside a host). */
  error: Error | null;
  /** The arguments the model called the tool with, once the host sends them. */
  input: Record<string, unknown> | null;
  /** The tool's result, once the host sends it. Null while it is running. */
  result: ToolResult | null;
  /** The host cancelled the tool call, so no result will come. */
  cancelled: boolean;
  /** The host's context: theme, display mode, safe-area insets and more. */
  hostContext: McpUiHostContext | undefined;
};

export function useToolApp(name: string): ToolApp {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [result, setResult] = useState<ToolResult | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // The iframe's height follows the content, so the host never shows a
    // second scroll bar inside the chat.
    autoResize: true,
    // Listeners go on before the app connects, so the first tool input and
    // result can't arrive before anyone is listening for them.
    onAppCreated: (created) => {
      created.addEventListener("toolinput", (params) => setInput(params.arguments ?? {}));
      created.addEventListener("toolresult", setResult);
      created.addEventListener("toolcancelled", () => setCancelled(true));
      created.addEventListener("hostcontextchanged", () => setHostContext(created.getHostContext()));
    },
  });

  // Once connected, the host's first context (sent during the handshake).
  useEffect(() => {
    if (isConnected) setHostContext(app?.getHostContext());
  }, [app, isConnected]);

  // The host's colours, fonts and light or dark theme, as the CSS variables
  // and data-theme attribute that shared/theme.css reads.
  useHostStyles(app, app?.getHostContext());

  // Keep clear of notches and of anything the host draws over the widget.
  const insets = hostContext?.safeAreaInsets;
  useEffect(() => {
    const style = document.body.style;
    style.paddingTop = `${insets?.top ?? 0}px`;
    style.paddingRight = `${insets?.right ?? 0}px`;
    style.paddingBottom = `${insets?.bottom ?? 0}px`;
    style.paddingLeft = `${insets?.left ?? 0}px`;
  }, [insets?.top, insets?.right, insets?.bottom, insets?.left]);

  return { app, isConnected, error, input, result, cancelled, hostContext };
}

/** The text of a tool result, for showing an error the tool explained. */
export function resultText(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? [])
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("\n");
}
