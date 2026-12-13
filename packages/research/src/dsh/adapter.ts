/**
 * The only place `@tack/research` touches DeepSeek Harness: a runtime-neutral
 * tool spec becomes a registered DSH tool, and the `{{molab_active_notes}}`
 * prompt variable is resolved in DSH's system-prompt assembly.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolSpec, ToolValue } from "../tools/types.js";

/** The DSH execution fields the research tools read (DSH's ToolRunContext). */
interface ResearchExec {
  signal: AbortSignal;
  agent?: { get?(name: "agentPresets"): { composedPreset(agent: object): string | undefined } | undefined };
}

/**
 * A tool value as plain JSON. DSH refuses a value that does not survive a JSON
 * round trip (an `undefined` field, a class instance), after the tool has
 * already acted — so the value is normalized here, once, for every tool.
 */
export function losslessValue(value: ToolValue): ToolValue {
  return JSON.parse(JSON.stringify(value)) as ToolValue;
}

/**
 * A runtime-neutral spec as a DSH tool. The value's text is what the model
 * reads; its meta is persisted.
 */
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
    execute: async (args: never, exec: ResearchExec) => {
      const preset = exec.agent?.get?.("agentPresets")?.composedPreset(exec.agent);
      const value = await spec.execute(args, { signal: exec.signal, preset });
      return losslessValue(value) as never;
    },
  } as never);
}

/** The parts of a DSH prompt assembly (dsh-system-prompt's `PromptAssembly`) the variable reads and extends. */
export interface PromptAssembly {
  sections: { text: string; interpolate?: boolean }[];
  contexts: { text: string; interpolate?: boolean }[];
  variables: Record<string, string | undefined>;
}

/** The parts of DSH's `AssembleContext` the variable reads: the assembling agent, when there is one. */
export interface AssembleContext {
  agent?: object;
  signal?: AbortSignal;
}

/**
 * A `system-prompt/assemble` listener that gives `name` the text `resolve`
 * reads, for every assembly whose sections or contexts reference `{{name}}`.
 * An agent reads it once, at its first such assembly, so its instructions
 * stay as they were when its session started; an assembly that does not
 * reference it reads nothing. A failed read fails the assembly.
 */
export function promptVariable(name: string, resolve: (signal?: AbortSignal) => Promise<string>) {
  const reference = `{{${name}}}`;
  const perAgent = new WeakMap<object, string>();
  const references = (entries: PromptAssembly["sections"]) => entries.some((entry) => entry.interpolate !== false && entry.text.includes(reference));
  return async (_assembly: PromptAssembly, context: AssembleContext, next: () => Promise<PromptAssembly>): Promise<PromptAssembly> => {
    const assembly = await next();
    if (!references(assembly.sections) && !references(assembly.contexts)) return assembly;
    const agent = context.agent;
    const text = (agent === undefined ? undefined : perAgent.get(agent)) ?? (await resolve(context.signal));
    if (agent !== undefined) perAgent.set(agent, text);
    return { ...assembly, variables: { ...assembly.variables, [name]: text } };
  };
}
