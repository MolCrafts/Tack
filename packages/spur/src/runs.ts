import type { Tokens } from "@tack/devkit";
import { apply, type Fact, noFacts, type Redo, type RunFacts } from "./facts.js";
import type { LoopRun } from "./launch.js";
import type { WorkflowMeta } from "./loop/meta.js";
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
  saved?: { provider: string; sessionId: string; cwd: string; args?: unknown; jobId?: string };
  journalLocation?: { root: string; execution: string };
  status: RunStatus;
  phase?: string;
  agents: RunAgent[];
  lines: RunLine[];
  /** What the loop reported about itself; a script of the model reports nothing. */
  facts?: RunFacts;
  startedAt: string;
  endedAt?: string;
  error?: string;
  /** It was cut off and nobody has carried it on or said why not (./resume.ts). */
  interrupted?: true;
  /** Somebody asked for its end, in these words: cut off before it got there, it does not go on by itself. */
  asked?: string;
  /** The run that carries this one on. */
  resumedAs?: string;
  /** The return value of a completed run started here. */
  value?: unknown;
  /** What the person told it, as the loop reports it. */
  paused?: boolean;
  pauseMode?: PauseMode;
  stopPolicy?: StopPolicy;
}

type Info = { id: string; meta: WorkflowMeta };

/** What the engine tells about a run after its start. */
interface Said {
  "workflow/phase": string;
  "workflow/log": string;
  /** From the loop only; DSH's engine has no such event. */
  "workflow/fact": Fact;
  "workflow/agent-start": Pick<RunAgent, "seq" | "label" | "phase" | "item" | "childId" | "conversation">;
  "workflow/agent-end": Pick<RunAgent, "seq" | "conversation" | "tokens"> & { outcome: Exclude<AgentOutcome, "running"> };
  /** `value`: from the loop only. */
  "workflow/end": { stopReason: Exclude<RunStatus, "running">; error?: string; value?: unknown };
}

export interface WorkflowEvents {
  on(event: "workflow/start", listener: (info: Info) => void): () => void;
  on<E extends keyof Said>(event: E, listener: (info: Info, said: Said[E]) => void): () => void;
}

/** Where the board keeps its runs across restarts (./persist.ts): one source for the panel, the session tab and `tack spur status`. */
export interface BoardStore {
  load(): RunView[];
  save(runs: RunView[]): void;
}

const CUT_SHORT = "interrupted: tack web stopped while the run was going";
const MAX_LINES = 4000;
/** Runs kept of each kind: those started here, and the scripts the model runs, which are many and would push the others out. */
const MAX_RUNS = 20;

type Live = Pick<LoopRun, "cancel" | "end" | "tell">;

export class RunBoard {
  private readonly runs = new Map<string, RunView>();
  private readonly live = new Map<string, Live>();
  private readonly records = new Map<string, RunRecord>();
  /** Runs started here that Tack's last stop or an error cut off, oldest first (./resume.ts). */
  readonly interrupted: RunView[];
  private saving: NodeJS.Timeout | undefined;
  /** The last save failed, and was reported. */
  private unsaved = false;

  constructor(
    private readonly store?: BoardStore,
    private readonly recorder: RunRecorder = () => undefined,
    private readonly warn: (message: string) => void = () => undefined,
  ) {
    for (const run of store?.load() ?? []) {
      this.runs.set(run.id, run);
      if (run.status !== "running") continue;
      // It was cut off when the process before this one died; one that was paused or asked to end does not go on by itself.
      const asked = run.asked ?? (run.paused ? "paused when tack web stopped (resume explicitly when ready)" : undefined);
      run.interrupted = asked === undefined ? true : undefined;
      this.ended(run, asked === undefined ? "error" : "cancelled", asked ?? CUT_SHORT);
    }
    this.interrupted = [...this.runs.values()].filter((run) => run.interrupted && run.saved !== undefined);
  }

  /** Write the board soon (coalesced); `flush` writes it now. */
  private changed(): void {
    this.saving ??= setTimeout(() => this.flush(), 500).unref();
  }

  flush(): void {
    clearTimeout(this.saving);
    this.saving = undefined;
    this.prune();
    try {
      this.store?.save([...this.runs.values()]);
      this.unsaved = false;
    } catch (error) {
      // The board stays usable in memory; a full disk is reported once, not twice a second.
      if (!this.unsaved) this.warn(`the board could not be saved, so a restart now loses what is new on it: ${(error as Error).message}`);
      this.unsaved = true;
    }
  }

  /** Subscribe the engine's events. */
  listen(events: WorkflowEvents): void {
    const on = <E extends keyof Said>(event: E, hear: (run: RunView, said: Said[E]) => void) =>
      events.on(event, ({ id }, said) => {
        hear(this.runs.get(id)!, said);
        this.changed();
      });
    events.on("workflow/start", ({ id, meta: { name, description, phases = [] } }) => {
      this.runs.set(id, { id, name, description, phases, status: "running", agents: [], lines: [], startedAt: this.stamp() });
      this.changed();
    });
    on("workflow/phase", (run, title) => {
      run.phase = title;
      this.line(run, "phase", title);
      this.records.get(run.id)?.phase(title);
    });
    on("workflow/log", (run, message) => {
      this.line(run, "log", message);
      this.records.get(run.id)?.line(message);
    });
    on("workflow/fact", (run, fact) => {
      const facts = (run.facts ??= noFacts());
      apply(facts, fact, this.stamp());
      if (fact.fact === "control") Object.assign(run, { paused: facts.paused, pauseMode: facts.pauseMode, stopPolicy: facts.stopPolicy });
    });
    on("workflow/agent-start", (run, agent) => {
      const redo = agent.item === undefined ? undefined : run.facts?.items[agent.item]?.redo;
      const entry: RunAgent = { ...agent, outcome: "running", startedAt: this.stamp(), redo };
      run.agents.push(entry);
      this.records.get(run.id)?.agentStart(entry);
    });
    on("workflow/agent-end", (run, end) => {
      const agent = Object.assign(run.agents.find(({ seq }) => seq === end.seq)!, end, { endedAt: this.stamp() });
      this.records.get(run.id)?.agentEnd(agent);
    });
    events.on("workflow/end", ({ id }, { stopReason, error, value }) => {
      const run = this.runs.get(id)!;
      // The jobs service cancels what is going when Tack stops: nobody asked for this run to end.
      const cut = run.interrupted === true && stopReason === "cancelled";
      this.ended(run, cut ? "error" : stopReason, cut ? CUT_SHORT : error);
      run.value = value;
      delete run.paused;
      delete run.pauseMode;
      this.live.delete(id);
      this.flush();
      this.records.get(id)?.end(run);
      this.records.delete(id);
    });
  }

  private ended(run: RunView, status: RunStatus, error: string | undefined): void {
    Object.assign(run, { status, error, endedAt: this.stamp() });
    for (const agent of run.agents) if (agent.outcome === "running") Object.assign(agent, { outcome: "cancelled", endedAt: run.endedAt });
  }

  /** This run is about to end, or ended, without anyone having asked for it. */
  cutOff(id: string): void {
    const run = this.runs.get(id)!;
    if (run.asked !== undefined) return;
    run.interrupted = true;
    this.flush();
  }

  /** Somebody asked for its end: on disk before anything else happens to it. */
  askedToEnd(id: string, reason: string): void {
    const run = this.runs.get(id)!;
    run.asked ??= reason;
    delete run.interrupted;
    this.flush();
  }

  /** Say on a run why it did not go on by itself. */
  notResumed(id: string, why: string): void {
    this.closed(id, `not carried on: ${why}`);
  }

  /** Say on a run that ended which run carries it on. */
  resumedAs(id: string, runId: string): void {
    this.runs.get(id)!.resumedAs = runId;
    this.closed(id, `resumed as ${runId}`);
  }

  private closed(id: string, note: string): void {
    const run = this.runs.get(id)!;
    delete run.interrupted;
    run.error = `${run.error ?? run.status}; ${note}`;
    this.flush();
  }

  /** Mark the run the engine just announced as started here, and open its record. */
  adopt(id: string, saved: NonNullable<RunView["saved"]>, live: Live): void {
    const run = this.runs.get(id)!;
    run.saved = saved;
    this.live.set(id, live);
    try {
      const record = this.recorder(run);
      if (record !== undefined) this.records.set(id, record);
    } catch (error) {
      this.warn(`run ${id} is not recorded in its workspace: ${(error as Error).message}`);
    }
    this.flush();
  }

  /** A run started here that is going, or the reason why nothing can be told it. */
  private going(id: string): Live {
    const live = this.live.get(id);
    if (live === undefined) throw Object.assign(new Error(`run ${id} is not a live spur run`), { status: 409 });
    return live;
  }

  cancel(id: string): void {
    const live = this.going(id);
    const reason = "cancelled by its owner (Spur panel or tack spur cancel)";
    this.askedToEnd(id, reason);
    live.cancel(reason);
  }

  /** End a run once the steps under way have answered: nothing they did is lost. */
  end(id: string): void {
    const live = this.going(id);
    this.askedToEnd(id, "asked to end after its steps");
    live.end();
  }

  /** Tell a run something; returns its answer, or throws with the reason. */
  tell(id: string, message: Message): string {
    const answer = this.going(id).tell(message);
    if (message.kind === "stop" && message.policy === "after_steps") this.askedToEnd(id, "asked to end after its steps");
    return answer;
  }

  canCancel(id: string): boolean {
    return this.live.has(id);
  }

  get(id: string): RunView | undefined {
    return this.runs.get(id);
  }

  /** Every run on the board, newest first. */
  list(): RunView[] {
    return [...this.runs.values()].reverse();
  }

  private stamp(): string {
    return new Date().toISOString();
  }

  private line(run: RunView, kind: RunLine["kind"], text: string): void {
    run.lines.push({ at: this.stamp(), kind, text });
    if (run.lines.length > MAX_LINES) run.lines.shift();
  }

  /** Forget the oldest settled runs of each kind; a live run is never dropped. */
  private prune(): void {
    for (const own of [true, false]) {
      const kind = [...this.runs.values()].filter((run) => (run.saved !== undefined) === own);
      for (const run of kind.slice(0, -MAX_RUNS)) if (run.status !== "running") this.runs.delete(run.id);
    }
  }
}
