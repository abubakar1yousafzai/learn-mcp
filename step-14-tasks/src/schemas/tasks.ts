import { z } from "zod";

// The MCP Tasks extension (io.modelcontextprotocol/tasks, Beta), step 14.
// SDK v2 has no helper for it yet, so its wire shapes are written here, from
// the Tasks overview and SEP-2663:
//   https://modelcontextprotocol.io/extensions/tasks/overview

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

// completed, failed and cancelled are final: once a task reaches one, it
// never changes again.
export const TASK_STATUSES = ["working", "input_required", "completed", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

// How long the server keeps answering for a task, from its creation: 3 days,
// the time Workers Free keeps a Workflow run's state. The report row in Neon
// lasts longer, but after this the run's own status may be gone.
export const TASK_TTL_MS = 3 * 24 * 60 * 60 * 1000;
// How often a client should poll tasks/get while the report is built.
export const TASK_POLL_INTERVAL_MS = 5000;

// The params of tasks/get (and, in prompt 4, tasks/cancel). Kept loose on
// purpose: any string up to 200 characters gets through, and the handler
// answers a malformed id exactly like an id that was never issued, so the
// shape of an error never says anything about which ids exist.
export const taskIdParamsSchema = z.object({
  taskId: z.string().min(1).max(200),
});
export type TaskIdParams = z.infer<typeof taskIdParamsSchema>;

// The fields every task carries (the spec's Task).
export type Task = {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string; // ISO 8601
  lastUpdatedAt: string; // ISO 8601
  ttlMs: number | null;
  pollIntervalMs?: number;
};

// A finished task's result is the tool result the call would have returned.
export type TaskToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

// A request the server needs the client to answer while the task waits
// (status input_required): here always an elicitation form.
export type TaskInputRequest = {
  method: "elicitation/create";
  params: {
    mode: "form";
    message: string;
    requestedSchema: {
      type: "object";
      properties: Record<string, { type: "boolean"; title: string; description?: string }>;
      required: string[];
    };
  };
};

// What tasks/get answers (the spec's DetailedTask): the task, plus its
// result once it is completed, or what it needs while it waits for input.
export type DetailedTask = Task & { result?: TaskToolResult; inputRequests?: Record<string, TaskInputRequest> };

// One answer to an elicitation form (the spec's ElicitResult), as tasks/update
// carries it, keyed like the inputRequests it answers. An answer to a key
// the task didn't ask for is ignored, as the extension says.
export const elicitAnswerSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

// What a tools/call answers instead of a tool result, to a client that
// declared the extension.
export type CreateTaskResult = Task & { resultType: "task" };
