/** Config, and the host lookups the tools and the panel share. */
import type { SessionHost } from "@tack/devkit";
import type { Launched, LaunchRequest } from "./launch.js";
import type { StopPolicy } from "./loop/types.js";
import type { RunBoard } from "./runs.js";

/** The one route of the panel and of `tack spur` (./web.ts). */
export const SPUR_API = "/api/tack/spur";

export interface WorkflowsConfig {
  /** Subagent provider of a run that names none. */
  provider: string;
  /** Rendered return value cap for the model. */
  maxResultChars: number;
  /** Per-run ceiling on agent calls. */
  maxTotalAgents?: number;
  /** Keep the board in `$TACK_HOME/spur/board.json` across restarts. */
  persist: boolean;
  /** Carry on by itself each run that Tack's stop or an error cut off (same args, provider and session). */
  resumeOnStart: boolean;
  /** Interrupt a worker agent that emits no activity for this many ms; 0 never does. */
  stallTimeoutMs: number;
  /** false: the agents that only read (the leads, the chief, Rein) run without the provider's read-only sandbox, held by their instructions; for a machine that refuses it. Default: false where Tack works without a sandbox (DSH_PERMISSION_MODE, which `tack` sets where Codex's config.toml says `danger-full-access`), else true. Rein's GitHub bot is not Spur's and keeps its own. */
  sandboxReaders: boolean;
}

export function parseConfig(row: Partial<WorkflowsConfig>, env: NodeJS.ProcessEnv = process.env): WorkflowsConfig {
  const persist = row.persist ?? true;
  const defaults = { provider: "codex", maxResultChars: 50_000, maxTotalAgents: Infinity, persist, resumeOnStart: persist, stallTimeoutMs: 15 * 60_000, sandboxReaders: env.DSH_PERMISSION_MODE !== "danger-full-access" };
  const config = { ...defaults, ...row };
  for (const name of Object.keys(defaults) as (keyof typeof defaults)[]) {
    if (typeof config[name] !== typeof defaults[name]) throw new Error(`tack-spur: ${name} must be a ${typeof defaults[name]}`);
  }
  if (config.resumeOnStart && !persist) throw new Error("tack-spur: resumeOnStart needs persist (the board is what remembers the runs)");
  return config;
}

/** The providers DSH can route an agent to in this composition. */
export const providers = (get: SessionHost): string[] => (get("subagents") as { list(): string[] } | undefined)?.list() ?? [];

/** A chief that may change Spur itself needs Rein (the row `subagent-rein` of @tack/rein) to approve each change: said at the start. */
export function needRein(get: SessionHost): void {
  if (!providers(get).includes("rein")) throw new Error("spur: chief_change requires Rein. Mount @tack/rein (row subagent-rein) or omit chief_change");
}

export interface Workflows {
  board: RunBoard;
  /** `resume` names a run that ended: the new one starts with everything it finished, and `gpus` is the budget somebody named for that. `stop`: how it is to end, as the run before it was told. `background: false`: the caller waits for the result. */
  run(request: Pick<LaunchRequest, "args" | "parent" | "toolCall" | "signal"> & { resume?: string; stop?: StopPolicy; gpus?: number; provider?: string; background?: boolean }): Launched & { provider: string };
}
