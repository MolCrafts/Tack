/**
 * Every workflow run the engine starts in this process, seen through the
 * engine's observe-only `workflow/*` events: runs started here and runs the
 * model writes with DSH's own `workflow` tool alike. The Workflows panel
 * reads this; nothing here can cancel a run it did not start (the engine
 * hands observers identities, never live runs).
 */

export type RunStatus = "running" | "completed" | "cancelled" | "error";
export type AgentOutcome = "running" | "completed" | "failed" | "cancelled";

export interface RunAgent {
  seq: number;
  label: string;
  phase?: string;
  childId: string;
  outcome: AgentOutcome;
  startedAt: string;
  endedAt?: string;
}

export interface RunLine {
  at: string;
  kind: "phase" | "log";
  text: string;
}

export interface RunView {
  id: string;
  name: string;
  description: string;
  phases: { title: string; detail?: string }[];
  /** Set for runs started by this plugin. */
  saved?: { path: string; origin: string; provider: string; sessionId: string; cwd: string; args?: unknown; jobId?: string };
  status: RunStatus;
  phase?: string;
  agents: RunAgent[];
  lines: RunLine[];
  startedAt: string;
  endedAt?: string;
  agentsStarted?: number;
  error?: string;
  /** The return value of a completed run started here. */
  value?: unknown;
}

interface Info {
  id: unknown;
  meta: { name: string; description: string; phases?: { title: string; detail?: string }[] };
}

export interface WorkflowEvents {
  on(event: "workflow/start", listener: (info: Info) => void): () => void;
  on(event: "workflow/phase", listener: (info: Info, title: string) => void): () => void;
  on(event: "workflow/log", listener: (info: Info, message: string) => void): () => void;
  on(event: "workflow/agent-start", listener: (info: Info, agent: { seq: number; label: string; phase?: string; childId: unknown }) => void): () => void;
  on(event: "workflow/agent-end", listener: (info: Info, agent: { seq: number; outcome: "completed" | "failed" | "cancelled" }) => void): () => void;
  on(event: "workflow/end", listener: (info: Info, result: { stopReason: "completed" | "cancelled" | "error"; error?: string; agentsStarted: number }) => void): () => void;
}

const MAX_LINES = 400;
const MAX_RUNS = 50;

export class RunBoard {
  private readonly runs = new Map<string, RunView>();
  private readonly pending = new Map<string, NonNullable<RunView["saved"]>>();
  private readonly cancels = new Map<string, (reason?: string) => void>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Subscribe the engine's events. */
  listen(ctx: WorkflowEvents): void {
    ctx.on("workflow/start", (info) => this.ensure(info));
    ctx.on("workflow/phase", (info, title) => {
      const run = this.ensure(info);
      run.phase = title;
      this.line(run, "phase", title);
    });
    ctx.on("workflow/log", (info, message) => this.line(this.ensure(info), "log", message));
    ctx.on("workflow/agent-start", (info, agent) => {
      const run = this.ensure(info);
      run.agents.push({ seq: agent.seq, label: agent.label, ...(agent.phase !== undefined && { phase: agent.phase }), childId: String(agent.childId), outcome: "running", startedAt: this.stamp() });
    });
    ctx.on("workflow/agent-end", (info, agent) => {
      const found = this.ensure(info).agents.find((entry) => entry.seq === agent.seq);
      if (found === undefined) return;
      found.outcome = agent.outcome;
      found.endedAt = this.stamp();
    });
    ctx.on("workflow/end", (info, result) => this.settle(String(info.id), result));
  }

  /** Mark the run the engine is about to announce as started here; called right after `start()` returns. */
  adopt(runId: string, saved: NonNullable<RunView["saved"]>, cancel: (reason?: string) => void): void {
    const run = this.runs.get(runId);
    if (run !== undefined) run.saved = saved;
    else this.pending.set(runId, saved);
    this.cancels.set(runId, cancel);
  }

  /** Record a run's settlement (the engine event, or the run's own result when it carries the value). */
  settle(runId: string, result: { stopReason: RunStatus; error?: string; agentsStarted: number; value?: unknown }): void {
    const run = this.runs.get(runId);
    if (run === undefined) return;
    if (run.status === "running") {
      run.status = result.stopReason;
      run.endedAt = this.stamp();
    }
    run.agentsStarted = result.agentsStarted;
    if (result.error !== undefined) run.error = result.error;
    if (result.value !== undefined) run.value = result.value;
    for (const agent of run.agents) {
      if (agent.outcome === "running" && run.status !== "running") {
        agent.outcome = "cancelled";
        agent.endedAt ??= run.endedAt;
      }
    }
    this.cancels.delete(runId);
  }

  /** Cancel a run started here. */
  cancel(runId: string, reason = "cancelled from the Workflows panel"): boolean {
    const cancel = this.cancels.get(runId);
    if (cancel === undefined) return false;
    cancel(reason);
    return true;
  }

  canCancel(runId: string): boolean {
    return this.cancels.has(runId);
  }

  get(runId: string): RunView | undefined {
    return this.runs.get(runId);
  }

  /** Every run on the board, newest first. */
  list(): RunView[] {
    return [...this.runs.values()].reverse();
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private line(run: RunView, kind: RunLine["kind"], text: string): void {
    run.lines.push({ at: this.stamp(), kind, text });
    if (run.lines.length > MAX_LINES) run.lines.splice(0, run.lines.length - MAX_LINES);
  }

  private ensure(info: Info): RunView {
    const id = String(info.id);
    let run = this.runs.get(id);
    if (run !== undefined) return run;
    const saved = this.pending.get(id);
    this.pending.delete(id);
    run = {
      id,
      name: info.meta.name,
      description: info.meta.description,
      phases: (info.meta.phases ?? []).map((phase) => ({ title: phase.title, ...(phase.detail !== undefined && { detail: phase.detail }) })),
      ...(saved !== undefined && { saved }),
      status: "running",
      agents: [],
      lines: [],
      startedAt: this.stamp(),
    };
    this.runs.set(id, run);
    // Forget the oldest settled runs; a live run is never dropped.
    if (this.runs.size > MAX_RUNS) {
      for (const [key, entry] of this.runs) {
        if (this.runs.size <= MAX_RUNS) break;
        if (entry.status !== "running") this.runs.delete(key);
      }
    }
    return run;
  }
}
