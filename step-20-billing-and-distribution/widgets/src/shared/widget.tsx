// What every widget does around its own screen: start React, check the
// tool's result, and say plainly when there is nothing to draw yet.

import { type ComponentType, type Dispatch, type ReactNode, type SetStateAction, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { z } from "zod";
import { Message } from "./components";
import "./theme.css";
import { resultText, type ToolApp } from "./use-tool-app";

export function mountWidget(Widget: ComponentType): void {
  const root = document.getElementById("root");
  if (!root) throw new Error("index.html needs a #root element.");
  createRoot(root).render(
    <StrictMode>
      <Widget />
    </StrictMode>,
  );
}

/**
 * The tool's structured result, checked against the schema the server
 * advertises for it. A new result from the model's call replaces the data; a
 * widget can also set it, after a call of its own.
 */
export function useToolData<T>(
  tool: ToolApp,
  schema: z.ZodType<T>,
  words: { failed: string; unknownShape: string },
): { data: T | null; setData: Dispatch<SetStateAction<T | null>>; problem: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { result } = tool;

  useEffect(() => {
    if (!result) return;
    if (result.isError) {
      setProblem(resultText(result) || words.failed);
      return;
    }
    const parsed = schema.safeParse(result.structuredContent);
    if (!parsed.success) {
      setProblem(words.unknownShape);
      return;
    }
    setProblem(null);
    setData(parsed.data);
    // Only a new result matters: the schema and the words never change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  return { data, setData, problem };
}

/** The sentence to show instead of the screen, or null when it can be drawn. */
export function waitingMessage(tool: ToolApp, problem: string | null, ready: boolean, words: { loading: string; cancelled: string }): ReactNode {
  if (tool.error) return <Message kind="error">Couldn't connect to the chat: {tool.error.message}</Message>;
  if (tool.cancelled) return <Message>{words.cancelled}</Message>;
  if (problem) return <Message kind="error">{problem}</Message>;
  return ready ? null : <Message>{words.loading}</Message>;
}
