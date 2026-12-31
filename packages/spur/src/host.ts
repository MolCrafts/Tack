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
  /** Keep the board in `$TACK_HOME/spur/board.json` across restarts (default on). */
  persist: boolean;
  /** Carry on by itself each run that Tack's stop or an error cut off (same args, provider and session); on unless set to false or `persist` is off. */
  resumeOnStart: boolean;
  /** Interrupt a worker agent that emits no activity for this many ms (0 disables; default 15 min). */
  stallTimeoutMs?: number;
  /** false: the steps that only read (Research, Review, Decide) run without the provider's read-only sandbox, held by their instructions; for a machine that refuses it. Default: false where Tack works without a sandbox (DSH_PERMISSION_MODE, which `tack` sets where Codex's config.toml says `danger-full-access`), else true. Rein's GitHub bot is not Spur's and keeps its own. */
  sandboxReaders?: boolean;
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): WorkflowsConfig {
  const value = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const provider = typeof value.provider === "string" && value.provider.trim() !== "" ? value.provider.trim() : "codex";
  const maxResultChars = typeof value.maxResultChars === "number" && value.maxResultChars > 0 ? Math.floor(value.maxResultChars) : 50_000;
  const maxTotalAgents = typeof value.maxTotalAgents === "number" && value.maxTotalAgents > 0 ? Math.floor(value.maxTotalAgents) : undefined;
  const persist = value.persist !== false;
  if (value.resumeOnStart !== undefined && typeof value.resumeOnStart !== "boolean") throw new Error("tack-spur: resumeOnStart must be a boolean");
  const resumeOnStart = (value.resumeOnStart as boolean | undefined) ?? persist;
  if (resumeOnStart && !persist) throw new Error("tack-spur: resumeOnStart needs persist (the board is what remembers the runs)");
  if (value.sandboxReaders !== undefined && typeof value.sandboxReaders !== "boolean") throw new Error("tack-spur: sandboxReaders must be a boolean");
  const stallTimeoutMs = typeof value.stallTimeoutMs === "number" && Number.isFinite(value.stallTimeoutMs) && value.stallTimeoutMs >= 0 ? Math.floor(value.stallTimeoutMs) : 15 * 60_000;
  return { provider, maxResultChars, persist, resumeOnStart, stallTimeoutMs, sandboxReaders: value.sandboxReaders ?? env.DSH_PERMISSION_MODE !== "danger-full-access", ...(maxTotalAgents !== undefined && { maxTotalAgents }) };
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

/** Rein's name on `ctx.subagents` (the row `subagent-rein` of @tack/rein). */
export const REVIEWER = "rein";

/** A run that has its work reviewed needs Rein mounted beside Spur: said at the start, and not hours later at the first review. */
export function needRein(get: (name: string) => unknown, changing = false): void {
  if (providers(get).includes(REVIEWER)) return;
  if (changing) throw new Error("spur: chief_change requires Rein even when project review is off. Mount @tack/rein (row subagent-rein) or omit chief_change");
  throw new Error("spur: Rein, who reviews the work, is not there: mount @tack/rein (its row subagent-rein), or run with args.review false");
}

export interface Workflows {
  board: RunBoard;
  /** `resume` names a run that ended: the new one starts with everything it finished, and `gpus` is the budget somebody named for that. */
  run(request: { args?: Record<string, unknown>; resume?: string; gpus?: number; provider?: string; parent: Agent; toolCall?: { callId: unknown; rootCallId?: unknown }; background?: boolean; signal?: AbortSignal }): { runId: string; jobId?: string; provider: string; result: Promise<WorkflowResult>; name: string };
}

