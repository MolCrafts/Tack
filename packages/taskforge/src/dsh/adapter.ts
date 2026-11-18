/**
 * The only place taskforge touches DSH: tool registration. DSH shapes are
 * described structurally; only `defineTool` is imported.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolSpec, ToolValue } from "../tools/types.js";

interface ToolRunContext {
  signal: AbortSignal;
  agent?: { readonly session: { readonly id: unknown } };
}

/** A tool value as plain JSON (DSH refuses values that do not survive a round trip). */
function lossless(value: ToolValue): ToolValue {
  return JSON.parse(JSON.stringify(value)) as ToolValue;
}

export function toDshTool(spec: ToolSpec<never>): unknown {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: { type: "json" },
      render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as ToolValue).text }],
      presentationMeta: (_args: unknown, value: unknown) => ((value as ToolValue).meta ?? null) as never,
    },
    execute: async (args: never, exec: ToolRunContext) => {
      let value: ToolValue;
      try {
        value = await spec.execute(args, { signal: exec.signal, ...(exec.agent !== undefined && { sessionId: String(exec.agent.session.id) }) });
      } catch (error) {
        value = { text: `${spec.name} failed: ${error instanceof Error ? error.message : String(error)}` };
      }
      return lossless(value) as never;
    },
  } as never);
}
