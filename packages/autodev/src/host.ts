/** Config, and the host lookups the tools and the panel share. */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { RunBoard } from "./runs.js";
import type { WorkflowResult } from "./launch.js";
import type { WorkflowMeta } from "./loop/meta.js";

export interface WorkflowsConfig {
  /** Subagent provider every `agent()` uses unless the script or the run names another. */
  provider: string;
  /** Rendered return value cap for the model. */
  maxResultChars: number;
  /** Per-run ceiling on `agent()` calls (the engine's own cap applies above it). */
  maxTotalAgents?: number;
  /** Keep the board in `$TACK_HOME/autodev/board.json` across restarts (default on). */
  persist: boolean;
  /** Carry on by itself each run that Tack's stop or an error cut off (same args, provider and session); on unless set to false or `persist` is off. */
  resumeOnStart: boolean;
}

export function parseConfig(raw: unknown): WorkflowsConfig {
  const value = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const provider = typeof value.provider === "string" && value.provider.trim() !== "" ? value.provider.trim() : "codex";
  const maxResultChars = typeof value.maxResultChars === "number" && value.maxResultChars > 0 ? Math.floor(value.maxResultChars) : 50_000;
  const maxTotalAgents = typeof value.maxTotalAgents === "number" && value.maxTotalAgents > 0 ? Math.floor(value.maxTotalAgents) : undefined;
  const persist = value.persist !== false;
  if (value.resumeOnStart !== undefined && typeof value.resumeOnStart !== "boolean") throw new Error("tack-autodev: resumeOnStart must be a boolean");
  const resumeOnStart = (value.resumeOnStart as boolean | undefined) ?? persist;
  if (resumeOnStart && !persist) throw new Error("tack-autodev: resumeOnStart needs persist (the board is what remembers the runs)");
  return { provider, maxResultChars, persist, resumeOnStart, ...(maxTotalAgents !== undefined && { maxTotalAgents }) };
}

interface SubagentRuntime {
  list(): string[];
}

/** What the loop is, for the panel. */
export function describeWorkflow({ phases, ...meta }: WorkflowMeta): Record<string, unknown> {
  return { ...meta, phases: (phases ?? []).map((phase) => phase.title) };
}

/** The providers DSH can route `agent()` to in this composition. */
export function providers(get: (name: string) => unknown): string[] {
  try {
    return (get("subagents") as SubagentRuntime | undefined)?.list() ?? [];
  } catch {
    return [];
  }
}

export interface Workflows {
  board: RunBoard;
  /** `resume` names a run that ended: the new one starts with everything it finished, and `gpus` is the budget somebody named for that. */
  run(request: { args?: Record<string, unknown>; resume?: string; gpus?: number; provider?: string; parent: Agent; toolCall?: { callId: unknown; rootCallId?: unknown }; background?: boolean; signal?: AbortSignal }): { runId: string; jobId?: string; provider: string; result: Promise<WorkflowResult>; name: string };
}

