/** Config, and the host lookups the tools and the panel share. */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SavedWorkflow } from "./catalog.js";
import type { RunBoard } from "./runs.js";
import type { WorkflowResult } from "./launch.js";

export interface WorkflowsConfig {
  /** Subagent provider every `agent()` uses unless the script or the run names another. */
  provider: string;
  /** Rendered return value cap for the model. */
  maxResultChars: number;
  /** Per-run ceiling on `agent()` calls (the engine's own cap applies above it). */
  maxTotalAgents?: number;
  /** Keep the board in `$TACK_HOME/autodev/board.json` across restarts (default on). */
  persist: boolean;
  /** On start, run again (same args, provider and session) each run the last restart cut off; default off. Needs `persist`. */
  resumeOnStart: boolean;
}

export function parseConfig(raw: unknown): WorkflowsConfig {
  const value = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const provider = typeof value.provider === "string" && value.provider.trim() !== "" ? value.provider.trim() : "codex";
  const maxResultChars = typeof value.maxResultChars === "number" && value.maxResultChars > 0 ? Math.floor(value.maxResultChars) : 50_000;
  const maxTotalAgents = typeof value.maxTotalAgents === "number" && value.maxTotalAgents > 0 ? Math.floor(value.maxTotalAgents) : undefined;
  const persist = value.persist !== false;
  if (value.resumeOnStart !== undefined && typeof value.resumeOnStart !== "boolean") throw new Error("tack-autodev: resumeOnStart must be a boolean");
  const resumeOnStart = value.resumeOnStart === true;
  if (resumeOnStart && !persist) throw new Error("tack-autodev: resumeOnStart needs persist (the board is what remembers the runs)");
  return { provider, maxResultChars, persist, resumeOnStart, ...(maxTotalAgents !== undefined && { maxTotalAgents }) };
}

interface WorkingDirectory {
  get(session: Agent["session"]): string;
}

interface SubagentRuntime {
  list(): string[];
}

/** The directory a session works in: DSH's working-directory service, else the session's original project. */
export function sessionCwd(get: (name: string) => unknown, agent: Agent): string {
  const service = get("workingDirectory") as WorkingDirectory | undefined;
  try {
    if (service !== undefined) return service.get(agent.session);
  } catch {
    // fall through to the header
  }
  const header = (agent.session as unknown as { header?: { cwd?: unknown } }).header;
  return typeof header?.cwd === "string" ? header.cwd : process.cwd();
}

/** What the catalog says about one workflow, for the model and the panel. */
export function describeWorkflow(workflow: SavedWorkflow): Record<string, unknown> {
  return {
    name: workflow.name,
    origin: workflow.origin,
    path: workflow.path,
    ...(workflow.meta !== undefined && {
      description: workflow.meta.description,
      ...(workflow.meta.whenToUse !== undefined && { whenToUse: workflow.meta.whenToUse }),
      phases: (workflow.meta.phases ?? []).map((phase) => phase.title),
    }),
    ...(workflow.problem !== undefined && { problem: workflow.problem }),
  };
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
  run(request: { args?: Record<string, unknown>; provider?: string; parent: Agent; toolCall?: { callId: unknown; rootCallId?: unknown }; background?: boolean; signal?: AbortSignal }): { runId: string; jobId?: string; provider: string; result: Promise<WorkflowResult>; workflow: SavedWorkflow };
}

