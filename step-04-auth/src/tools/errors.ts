// Helpers for errors the model can act on. A tool never throws to the
// client: it returns isError: true with text that says what went wrong
// and what to do next, so the model can fix its call or tell the user.
//
// Bad input never reaches these helpers. The SDK checks every call against
// the tool's Zod schema first and returns the schema's message as a tool
// error, which is why the schemas carry their own clear messages.

type ToolError = {
  isError: true;
  content: [{ type: "text"; text: string }];
};

export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

// For a failure we did not expect (KV down, a timeout, a stored note in the
// wrong shape). The details go to the Worker's logs for us; the model gets a
// plain message without internals, because tool output is shown to users.
// `retry` says what a safe retry looks like for this tool: reads can simply
// run again, but create_note must check first, or a retry could save the
// note twice.
export function storageError(tool: string, error: unknown, retry = "Try the same call once more."): ToolError {
  console.error(JSON.stringify({ event: "tool_storage_error", tool, error: String(error) }));
  return toolError(
    `The notes store could not be reached just now. ${retry} ` +
      "If it fails again, tell the user the notes service is having trouble.",
  );
}
