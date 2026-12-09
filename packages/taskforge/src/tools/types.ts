/**
 * Runtime-neutral tool specs (the `packages/research` pattern): nothing under
 * `tools/` imports DSH. `dsh/adapter.ts` turns each spec into a DSH tool;
 * tests call `execute` directly.
 */
import type { TaskforgeConfig } from "../config.js";
import type { BlindAlarms } from "../alarm.js";
import type { Jobs } from "../jobs.js";

export interface ToolExec {
  signal: AbortSignal;
  /** The calling DSH session (host-provided): blind completions are delivered back to it. */
  sessionId?: string;
}

export interface ToolValue {
  text: string;
  meta?: unknown;
}

/** dsh-tools' parameter DSL, kept structural. */
export type ParameterSpec = Record<string, Record<string, unknown>>;

export interface ToolSpec<A = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: ParameterSpec;
  execute(args: A, exec: ToolExec): Promise<ToolValue>;
}

export interface TaskforgeDeps {
  config: TaskforgeConfig;
  jobs: Jobs;
  alarms: BlindAlarms;
}

export function json(value: unknown, limit = 14_000): string {
  const text = JSON.stringify(value, null, 2) ?? "null";
  return text.length > limit ? `${text.slice(0, limit)}\n…(truncated; ${text.length} characters)` : text;
}
