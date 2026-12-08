// A build check, not a product screen: it proves that React, the standard
// MCP Apps runtime (@modelcontextprotocol/ext-apps) and the shared theme
// bundle into one self-contained HTML file. It connects to the host and
// shows the theme and the tool result it receives. The real widgets
// (OrdersTable, SalesChart, OrderForm) replace it.

import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";

type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

function Hello() {
  const [result, setResult] = useState<ToolResult | null>(null);

  // Standard MCP Apps only: no window.openai, nothing host-specific.
  // Handlers are set in onAppCreated, before the app connects, so the
  // first tool result can't arrive before we are listening for it.
  const { app, isConnected, error } = useApp({
    appInfo: { name: "stockroom-build-check", version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolresult = setResult;
    },
  });

  // The host's colours, fonts and light or dark theme (see theme.css).
  useHostStyles(app, app?.getHostContext());

  if (error) return <p className="w-card w-error">Could not connect to the chat: {error.message}</p>;
  if (!isConnected) return <p className="w-card w-muted">Connecting…</p>;

  const keys = result?.structuredContent ? Object.keys(result.structuredContent).join(", ") : "none yet";
  return (
    <div className="w-card">
      <strong>Widget build works.</strong>
      <p className="w-muted">
        Theme: {app?.getHostContext()?.theme ?? "not sent"}. Structured result fields: {keys}.
      </p>
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("index.html needs a #root element.");
createRoot(root).render(
  <StrictMode>
    <Hello />
  </StrictMode>,
);
