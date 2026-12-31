import { apply, type Fact, noFacts, type Redo, type RunFacts } from "./facts.js";
import type { Tokens } from "@tack/devkit";
import type { Message, PauseMode, StopPolicy } from "./loop/types.js";
import type { RunRecord, RunRecorder } from "./record.js";

/**
 * Every workflow run the engine starts in this process, seen through the
 * engine's observe-only `workflow/*` events: runs started here and runs the
 * model writes with DSH's own `workflow` tool alike. The Spur panel
 * reads this; nothing here can cancel a run it did not start (the engine
 * hands observers identities, never live runs). Runs started here are also
 * written to the session's workspace by the recorder (./record.ts).
 */

/** How a run started here is ended (./launch.ts `WorkflowRun`). */
type Ending = { cancel(reason?: string): void; end?(): void; tell?(message: Message): string };

export type RunStatus = "running" | "completed" | "cancelled" | "error";
export type AgentOutcome = "running" | "completed" | "failed" | "cancelled";

export interface RunAgent {
  seq: number;
  label: string;
  phase?: string;
  /** The item it works for; absent when it serves the whole run. */
  item?: string;
  childId: string;
  /** Stable provider conversation/thread id, shared across restarts when resumed. */
  conversation?: string;
  outcome: AgentOutcome;
  startedAt: string;
  endedAt?: string;
  tokens?: Tokens;
  /** The item was worked on again when it started, and why (./facts.ts). */
  redo?: Redo;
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
  saved?: { provider: string; sessionId: string; cwd: string; labRoot?: string; args?: unknown; jobId?: string };
  journalLocation?: { root: string; execution: string };
  status: RunStatus;
  phase?: string;
  agents: RunAgent[];
  lines: RunLine[];
  /** What the loop reported about itself; a pipeline and a script of the model report nothing. */
  facts?: RunFacts;
  startedAt: string;
  endedAt?: string;
  agentsStarted?: number;
  error?: string;
  /** It was cut off and nobody has carried it on or said why not (./resume.ts). */
  interrupted?: true;
  /** Somebody asked for its end, in these words: cut off before it got there, it does not go on by itself. */
  asked?: string;
  /** The run that carries this one on. */
  resumedAs?: string;
  /** The return value of a completed run started here. */
  value?: unknown;
  /** Live control state reflected from `workflow/fact` `"control"` events. */
  paused?: boolean;
  pauseMode?: PauseMode;
  stopPolicy?: StopPolicy;
}

/** A run of dev and opt stages (./core/series.ts), not of the loop. */
export const isPipeline = (run: Pick<RunView, "saved">): boolean => (run.saved?.args as { pipeline?: unknown } | undefined)?.pipeline !== undefined;

interface Info {
  id: unknown;
  meta: { name: string; description: string; phases?: { title: string; detail?: string }[] };
}

export interface WorkflowEvents {
  on(event: "workflow/start", listener: (info: Info) => void): () => void;
  on(event: "workflow/phase", listener: (info: Info, title: string) => void): () => void;
  on(event: "workflow/log", listener: (info: Info, message: string) => void): () => void;
  /** From the loop only; DSH's engine has no such event. */
  on(event: "workflow/fact", listener: (info: Info, fact: Fact) => void): () => void;
  on(event: "workflow/agent-start", listener: (info: Info, agent: { seq: number; label: string; phase?: string; item?: string; childId: unknown; conversation?: string }) => void): () => void;
  on(event: "workflow/agent-end", listener: (info: Info, agent: { seq: number; outcome: "completed" | "failed" | "cancelled"; conversation?: string; tokens?: Tokens }) => void): () => void;
  on(event: "workflow/end", listener: (info: Info, result: { stopReason: "completed" | "cancelled" | "error"; error?: string; agentsStarted: number }) => void): () => void;
}

/** Where the board keeps its runs across restarts (./persist.ts): one source for the panel, the session tab and `tack spur status`. */
export interface BoardStore {
  load(): RunView[];
  save(runs: RunView[]): void;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const CUT_SHORT = "interrupted: tack web stopped while the run was going";
const MAX_LINES = 4000;
/** Runs kept of each kind: those started here, and the scripts the model runs, which are many and would push the others out. */
const MAX_RUNS = 20;

export class RunBoard {
  private readonly runs = new Map<string, RunView>();
  private readonly pending = new Map<string, NonNullable<RunView["saved"]>>();
  private readonly live = new Map<string, Ending>();
  private readonly records = new Map<string, RunRecord>();
  /** Runs started here that Tack's last stop or an error cut off, oldest first (./resume.ts). */
  readonly interrupted: RunView[] = [];

  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last save failed, and was reported. */
  private unsaved = false;

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly recorder?: RunRecorder,
    private readonly store?: BoardStore,
    private readonly warn: (message: string) => void = () => undefined,
  ) {
    // Runs kept from an earlier process: one still running then was cut off when it died, unless it was explicitly paused by its owner.
    for (const run of store?.load() ?? []) {
      if (run.status === "running") {
        if (run.paused === true || run.asked !== undefined) {
          delete run.interrupted;
          run.status = "cancelled";
          run.error ??= run.asked ?? "paused when tack web stopped (resume explicitly when ready)";
        } else {
          run.interrupted = true;
          run.status = "error";
          run.error ??= CUT_SHORT;
        }
        run.endedAt ??= this.stamp();
        for (const agent of run.agents) if (agent.outcome === "running") agent.outcome = "cancelled";
      }
      if (run.interrupted && run.saved !== undefined) this.interrupted.push(run);
      this.runs.set(run.id, run);
    }
  }

  /** Write the board soon (coalesced); `flush` writes it now. */
  private changed(): void {
    if (this.store === undefined || this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => this.flush(), 500);
    (this.saveTimer as { unref?: () => void }).unref?.();
  }

  flush(): void {
    if (this.saveTimer !== undefined) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    try {
      this.store?.save([...this.runs.values()]);
      this.unsaved = false;
    } catch (error) {
      // The board stays usable in memory; a full disk is reported once, not twice a second.
      if (!this.unsaved) this.warn(`the board could not be saved, so a restart now loses what is new on it: ${reasonOf(error)}`);
      this.unsaved = true;
    }
  }

  /** Open the record of a run started here and replay what the board already holds. */
  private record(run: RunView): void {
    if (this.recorder === undefined || run.saved === undefined || this.records.has(run.id)) return;
    let record: RunRecord | undefined;
    try {
      record = this.recorder(run);
    } catch (error) {
      this.warn(`run ${run.id} is not recorded in its workspace: ${reasonOf(error)}`);
      return;
    }
    if (record === undefined) return;
    this.records.set(run.id, record);
    for (const line of run.lines) {
      if (line.kind === "phase") record.phase(line.text);
      else record.line(line.text);
    }
    for (const agent of run.agents) {
      record.agentStart(agent);
      if (agent.outcome !== "running") record.agentEnd(agent);
    }
  }

  /** Subscribe the engine's events. */
  listen(ctx: WorkflowEvents): void {
    ctx.on("workflow/start", (info) => this.ensure(info));
    ctx.on("workflow/phase", (info, title) => {
      const run = this.ensure(info);
      run.phase = title;
      this.line(run, "phase", title);
      this.records.get(run.id)?.phase(title);
      this.changed();
    });
    ctx.on("workflow/log", (info, message) => {
      const run = this.ensure(info);
      this.line(run, "log", message);
      this.records.get(run.id)?.line(message);
      this.changed();
    });
    ctx.on("workflow/fact", (info, fact) => {
      const run = this.ensure(info);
      apply((run.facts ??= noFacts()), fact, this.stamp());
      if (fact.fact === "control") {
        if (fact.paused !== undefined) run.paused = fact.paused;
        if (fact.pauseMode !== undefined) run.pauseMode = fact.pauseMode;
        else if (fact.paused === false) delete run.pauseMode;
        if (fact.stopPolicy !== undefined) run.stopPolicy = fact.stopPolicy;
      }
      this.changed();
    });
    ctx.on("workflow/agent-start", (info, agent) => {
      const run = this.ensure(info);
      const redo = agent.item === undefined ? undefined : run.facts?.items[agent.item]?.redo;
      const entry: RunAgent = { seq: agent.seq, label: agent.label, ...(agent.phase !== undefined && { phase: agent.phase }), ...(agent.item !== undefined && { item: agent.item }), childId: String(agent.childId), ...(agent.conversation !== undefined && { conversation: agent.conversation }), outcome: "running", startedAt: this.stamp(), ...(redo !== undefined && { redo }) };
      run.agents.push(entry);
      this.records.get(run.id)?.agentStart(entry);
      this.changed();
    });
    ctx.on("workflow/agent-end", (info, agent) => {
      const run = this.ensure(info);
      const found = run.agents.find((entry) => entry.seq === agent.seq);
      if (found === undefined) return;
      found.outcome = agent.outcome;
      found.endedAt = this.stamp();
      if (agent.conversation !== undefined) found.conversation = agent.conversation;
      if (agent.tokens !== undefined) found.tokens = agent.tokens;
      this.records.get(run.id)?.agentEnd(found);
      this.changed();
    });
    ctx.on("workflow/end", (info, result) => this.settle(String(info.id), result));
  }

  /** This run is about to end, or ended, without anyone having asked for it. */
  cutOff(id: string): void {
    const run = this.runs.get(id);
    if (run === undefined || run.asked !== undefined) return;
    run.interrupted = true;
    this.flush();
  }

  /** Somebody asked for its end: on disk before anything else happens to it. */
  askedToEnd(id: string, reason: string): void {
    const run = this.runs.get(id);
    if (run?.status !== "running") return;
    run.asked ??= reason;
    delete run.interrupted;
    this.flush();
  }

  /** Say on a run why it did not go on by itself. */
  notResumed(id: string, why: string): void {
    const run = this.runs.get(id);
    if (run === undefined) return;
    delete run.interrupted;
    run.error = `${run.error ?? run.status}; not carried on: ${why}`;
    this.flush();
  }

  /** Say on a run that ended which run carries it on. */
  resumedAs(id: string, runId: string): void {
    const run = this.runs.get(id);
    if (run === undefined) return;
    run.resumedAs = runId;
    delete run.interrupted;
    run.error = `${run.error ?? run.status}; resumed as ${runId}`;
    this.flush();
  }

  /** Mark the run the engine is about to announce as started here; called right after `start()` returns. */
  adopt(runId: string, saved: NonNullable<RunView["saved"]>, live: Ending): void {
    const run = this.runs.get(runId);
    if (run !== undefined) {
      run.saved = saved;
      this.record(run);
      this.prune();
    } else this.pending.set(runId, saved);
    this.live.set(runId, live);
    this.flush();
  }

  /**
   * Record a run's settlement: the engine event, then (for a run started
   * here) the run's own result with its value, `final`, which closes its record.
   */
  settle(runId: string, result: { stopReason: RunStatus; error?: string; agentsStarted: number; value?: unknown }, final = false): void {
    const run = this.runs.get(runId);
    if (run === undefined) return;
    // The jobs service cancels what is going when Tack stops: nobody asked for this run to end.
    const cut = run.interrupted === true && result.stopReason === "cancelled";
    if (run.status === "running") {
      run.status = cut ? "error" : result.stopReason;
      run.endedAt = this.stamp();
    }
    if (run.status !== "running") {
      delete run.paused;
      delete run.pauseMode;
    }
    run.agentsStarted = result.agentsStarted;
    if (cut) run.error = CUT_SHORT;
    else if (result.error !== undefined) run.error = result.error;
    if (result.value !== undefined) run.value = result.value;
    for (const agent of run.agents) {
      if (agent.outcome === "running" && run.status !== "running") {
        agent.outcome = "cancelled";
        agent.endedAt ??= run.endedAt;
      }
    }
    this.live.delete(runId);
    this.flush();
    const record = this.records.get(runId);
    if (final && record !== undefined) {
      this.records.delete(runId);
      record.end(run);
    }
  }

  /** Cancel a run started here. */
  cancel(runId: string, reason = "cancelled by its owner (Spur panel or tack spur cancel)"): boolean {
    const live = this.live.get(runId);
    if (live !== undefined) this.askedToEnd(runId, reason);
    live?.cancel(reason);
    return live !== undefined;
  }

  /** End a run started here once the steps under way have answered: nothing they did is lost. */
  end(runId: string): boolean {
    // A pipeline has no steps to stop between.
    const live = (this.runs.get(runId)?.saved?.args as { pipeline?: unknown } | undefined)?.pipeline === undefined ? this.live.get(runId) : undefined;
    if (live?.end !== undefined) this.askedToEnd(runId, "asked to end after its steps");
    live?.end?.();
    return live?.end !== undefined;
  }

  /** Pause a live run of the spur loop (freezes new dispatches & step launches without dropping in-flight steps). */
  pause(runId: string, mode: PauseMode = "after_steps"): string {
    return this.tell(runId, { kind: "pause", mode });
  }

  /** Resume a paused run of the spur loop. */
  unpause(runId: string): string {
    return this.tell(runId, { kind: "unpause" });
  }

  /** Stop a live run with an explicit policy (`immediate`, `after_steps`, `after_items`, or `after_queue`). */
  stop(runId: string, policy: StopPolicy, reason?: string): { stopped: boolean; status: string } {
    const live = this.live.get(runId);
    if (live === undefined) return { stopped: false, status: "run is not live" };
    if (policy === "immediate") {
      this.cancel(runId, reason);
      return { stopped: true, status: "cancelled" };
    }
    const run = this.runs.get(runId);
    if (run !== undefined && isPipeline(run)) {
      throw new Error("a pipeline run only supports immediate cancel");
    }
    if (live.tell !== undefined) {
      if (policy === "after_steps") this.askedToEnd(runId, "asked to end after its steps");
      return { stopped: true, status: live.tell({ kind: "stop", policy }) };
    }
    if (policy === "after_steps" && this.end(runId)) {
      return { stopped: true, status: "stopping after in-flight steps finish" };
    }
    throw new Error(`run ${runId} is not a live run of the spur loop`);
  }

  /** Tell a run of the loop started here something; returns its answer, or throws with the reason. */
  tell(runId: string, message: Message): string {
    const live = this.live.get(runId);
    if (live?.tell === undefined || isPipeline(this.runs.get(runId)!)) throw new Error(`run ${runId} is not a live run of the spur loop`);
    return live.tell(message);
  }

  canCancel(runId: string): boolean {
    return this.live.has(runId);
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
    this.record(run);
    this.changed();
    this.prune();
    return run;
  }

  /** Forget the oldest settled runs of each kind; a live run is never dropped. */
  private prune(): void {
    for (const own of [true, false]) {
      const kind = [...this.runs.values()].filter((run) => (run.saved !== undefined) === own);
      const settled = kind.filter((run) => run.status !== "running");
      for (const run of settled.slice(0, Math.max(kind.length - MAX_RUNS, 0))) this.runs.delete(run.id);
    }
  }
}
