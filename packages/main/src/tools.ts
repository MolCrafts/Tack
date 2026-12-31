/**
 * DSH's tools, served to the native session over MCP. The engine keeps its
 * own shell, file, search and plan tools (they run unattended, within the
 * session's permission level), so DSH's versions of those are left out; everything else the
 * session's agent may call — ask_user_question, schedule_*, job_*, molab_*,
 * workflow_*, subagent_*, MCP connectors, plugin tools — runs through DSH's
 * tool runtime as the DSH session's agent, with DSH's own policy and approvals.
 */
import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@tack/harness";

/** DSH tools the engines own natively. */
export const NATIVE_OWNED: ReadonlySet<string> = new Set([
  "bash", "pwsh", "read", "read_image", "write", "edit", "glob", "grep", "todo_write", "working_directory", "web_search",
]);

interface ToolSchema {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
}

export interface ToolRuntime {
  schemas(scope?: unknown): ToolSchema[];
  execute(input: { callId: string; name: string; arguments: unknown; agent?: unknown; signal: AbortSignal }): Promise<{ isError: boolean; content: readonly { type: string; text?: string }[]; error?: { message?: string } }>;
}

/** Text a tool result shows the engine. */
export function resultText(result: Awaited<ReturnType<ToolRuntime["execute"]>>): string {
  const text = result.content.map((block) => (block.type === "text" ? (block.text ?? "") : `[${block.type}]`)).filter((part) => part !== "").join("\n");
  if (text !== "") return text;
  return result.isError ? (result.error?.message ?? "the tool failed") : "(no output)";
}

/** The bridge's view of DSH's tools for one agent. */
export function dshTools(tools: ToolRuntime, agent: unknown): ToolDefinition[] {
  return tools
    .schemas(agent)
    .filter((schema) => !NATIVE_OWNED.has(schema.name))
    .map((schema) => ({
      name: schema.name,
      description: schema.description ?? "",
      parameters: schema.parameters ?? schema.inputSchema ?? { type: "object", properties: {} },
      async execute(args: never, context) {
        const result = await tools.execute({ callId: `tack-main-${randomUUID()}`, name: schema.name, arguments: args, agent, signal: context.signal });
        if (result.isError) throw new Error(resultText(result));
        return resultText(result);
      },
    }));
}
