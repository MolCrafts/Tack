/**
 * Start an autodev run under a live agent, the way DSH's own `workflow` tool
 * starts one in the background: the run is an owned job (its settlement reaches the owner as a completion
 * notice, `job_output`/`job_kill` work on it), and its lifecycle is written
 * to the owner's session as the `tool-workflow/*` records, so DSH's
 * conversation node shows the run with its phases and members.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { WorkflowMeta } from "./loop/meta.js";
import type { Message } from "./loop/types.js";
import type { RunBoard } from "./runs.js";

export interface WorkflowResult {
  value: unknown;
  stopReason: "completed" | "cancelled" | "error";
  error?: string;
  agentsStarted: number;
}

export interface WorkflowRun {
  readonly id: unknown;
  readonly meta: WorkflowMeta;
  readonly result: Promise<WorkflowResult>;
  cancel(reason?: string): void;
  /** Ends the run once the steps under way have answered; absent where a run cannot. */
  end?(): void;
  /** A decision or more work for a run that is going; returns what became of it. */
  tell?(message: Message): string;
  dispose(): Promise<void>;
}

export interface RunRequest {
  meta: WorkflowMeta;
  args?: unknown;
  subagentProvider?: string;
  maxTotalAgents?: number;
  parent: Agent;
  signal?: AbortSignal;
}

/** Runs autodev in this process (./core/engine.ts). */
export interface RunEngine {
  start(request: RunRequest): WorkflowRun;
}

/** DSH's engine (`ctx.workflowEngine`): runs a script. */
export interface WorkflowEngine {
  start(request: RunRequest & { script: string }): WorkflowRun;
}

interface JobHandle {
  readonly id: string;
  append(text: string, options?: { channel?: string }): void;
  updateProgress(line: string): void;
}

export interface Jobs {
  start(spec: {
    kind: string;
    label: string;
    owner?: unknown;
    toolCall?: { callId: unknown; rootCallId?: unknown };
    run(job: JobHandle): { cancel(reason?: string): void; done: Promise<{ status: string; detail?: string; result?: string }> };
  }): string;
}

/** The session-record slice: append one durable event. */
interface RecordSession {
  append(type: string, data: unknown): void;
}

/** The workflow/* event taps the job ring and session records follow. */
export interface Taps {
  on(event: "workflow/phase", listener: (info: { id: unknown }, title: string) => void): () => void;
  on(event: "workflow/log", listener: (info: { id: unknown }, message: string) => void): () => void;
  on(event: "workflow/agent-start", listener: (info: { id: unknown }, agent: { seq: number; label: string; phase?: string; childId: unknown }) => void): () => void;
  on(event: "workflow/agent-end", listener: (info: { id: unknown }, agent: { seq: number; outcome: string }) => void): () => void;
}

export interface LaunchDeps {
  engine: RunEngine;
  jobs: () => Jobs | undefined;
  board: RunBoard;
  logger: { warn(message: string): void };
  maxResultChars: number;
}

export interface LaunchRequest {
  meta: WorkflowMeta;
  args?: Record<string, unknown>;
  provider: string;
  maxTotalAgents?: number;
  parent: Agent;
  cwd: string;
  labRoot?: string;
  toolCall?: { callId: unknown; rootCallId?: unknown };
  /** Run as an owned job (default). False runs it plainly: the caller awaits `result`. */
  background?: boolean;
  /** Cancels a foreground run. */
  signal?: AbortSignal;
}

/** The run started for a request, and the job that owns it (absent without a job registry). */
export interface Launched {
  runId: string;
  jobId?: string;
  result: Promise<WorkflowResult>;
}

/** What the jobs service says when it cancels a job because Tack stops or the session's agent is closed, not because someone killed it (DSH `dsh-jobs-local`, `cancelForTeardown`). */
export const TEARDOWN = ["jobs service disposed", "owner disposed"];

export function renderResult(name: string, result: WorkflowResult, maxChars: number): string {
  const count = `${result.agentsStarted} agent${result.agentsStarted === 1 ? "" : "s"}`;
  if (result.stopReason === "cancelled") return `workflow "${name}" was cancelled (${count})${result.error === undefined ? "" : `: ${result.error}`}`;
  if (result.stopReason === "error") return `workflow "${name}" failed (${count}): ${result.error ?? "unknown error"}`;
  const rendered = JSON.stringify(result.value, null, 2) ?? "null";
  const clipped = rendered.length > maxChars ? `${rendered.slice(0, maxChars)}\n… [truncated: ${rendered.length - maxChars} more characters]` : rendered;
  return `workflow "${name}" completed (${count}).\nReturn value:\n${clipped}`;
}

/**
 * Routes the engine's per-run events to whoever follows that run: its job
 * ring and its owner's session records. One router per plugin.
 */
export class Followers {
  private readonly jobs = new Map<string, JobHandle>();
  private readonly sessions = new Map<string, RecordSession>();

  constructor(taps: Taps, private readonly logger: { warn(message: string): void }) {
    taps.on("workflow/phase", (info, title) => {
      const job = this.jobs.get(String(info.id));
      job?.updateProgress(title);
      job?.append(`▸ ${title}\n`, { channel: "log" });
    });
    taps.on("workflow/log", (info, message) => this.jobs.get(String(info.id))?.append(`${message}\n`, { channel: "log" }));
    taps.on("workflow/agent-start", (info, agent) => {
      const id = String(info.id);
      this.jobs.get(id)?.append(`agent #${agent.seq} ${agent.label} started\n`, { channel: "log" });
      this.record(id, "tool-workflow/agent-start", { runId: id, seq: agent.seq, label: agent.label, ...(agent.phase !== undefined && { phase: agent.phase }), childId: agent.childId });
    });
    taps.on("workflow/agent-end", (info, agent) => {
      const id = String(info.id);
      this.jobs.get(id)?.append(`agent #${agent.seq} ${agent.outcome}\n`, { channel: "log" });
      this.record(id, "tool-workflow/agent-end", { runId: id, seq: agent.seq, outcome: agent.outcome });
    });
  }

  follow(runId: string, name: string, session: RecordSession, job?: JobHandle): void {
    if (job !== undefined) this.jobs.set(runId, job);
    this.sessions.set(runId, session);
    this.record(runId, "tool-workflow/run-start", { runId, name });
  }

  finish(runId: string, stopReason: string): void {
    this.record(runId, "tool-workflow/run-end", { runId, stopReason });
    this.jobs.delete(runId);
    this.sessions.delete(runId);
  }

  /** Append a record; the first failure stops recording this run (DSH's own rule), never the run. */
  private record(runId: string, type: string, data: unknown): void {
    const session = this.sessions.get(runId);
    if (session === undefined) return;
    try {
      session.append(type, data);
    } catch (error) {
      this.sessions.delete(runId);
      this.logger.warn(`tack-autodev: stopped recording run ${runId} after ${type} failed: ${String(error)}`);
    }
  }
}

/** Start the run as an owned job (or plainly, without a job registry). */
export function launch(deps: LaunchDeps, followers: Followers, request: LaunchRequest): Launched {
  const { meta, parent } = request;
  const { name } = meta;
  let run: WorkflowRun | undefined;
  let settled: Promise<WorkflowResult> | undefined;
  const begin = (job?: JobHandle): WorkflowRun => {
    const started = deps.engine.start({
      meta,
      ...(request.args !== undefined && { args: request.args }),
      subagentProvider: request.provider,
      ...(request.maxTotalAgents !== undefined && { maxTotalAgents: request.maxTotalAgents }),
      parent,
    });
    const runId = String(started.id);
    followers.follow(runId, name, parent.session as unknown as RecordSession, job);
    deps.board.adopt(runId, {
      provider: request.provider,
      sessionId: String(parent.session.id),
      cwd: request.cwd,
      ...(request.labRoot && { labRoot: request.labRoot }),
      ...(request.args !== undefined && { args: request.args }),
      ...(job !== undefined && { jobId: job.id }),
    }, started);
    settled = started.result.then(async (result) => {
      try {
        await started.dispose();
      } catch (error) {
        deps.logger.warn(`tack-autodev: run ${runId} dispose failed: ${String(error)}`);
      }
      followers.finish(runId, result.stopReason);
      deps.board.settle(runId, result, true);
      return result;
    });
    return started;
  };

  const jobs = request.background === false ? undefined : deps.jobs();
  if (jobs === undefined) {
    const started = begin();
    const { signal } = request;
    if (signal !== undefined) {
      const onAbort = () => started.cancel("parent step aborted");
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      void settled!.finally(() => signal.removeEventListener("abort", onAbort));
    }
    return { runId: String(started.id), result: settled! };
  }
  const jobId = jobs.start({
    // The job kind names the session's Tack task (the tackTasks projection) and its right-sidebar tab.
    kind: "autodev",
    label: name,
    owner: parent.id,
    ...(request.toolCall !== undefined && { toolCall: request.toolCall }),
    run: (job) => {
      run = begin(job);
      return {
        cancel: (reason) => {
          if (reason !== undefined && TEARDOWN.includes(reason)) deps.board.cutOff(String(run!.id));
          run!.cancel(reason ?? "workflow job killed");
        },
        done: settled!.then((result) => {
          if (result.stopReason === "completed") return { status: "completed", detail: `${result.agentsStarted} agent${result.agentsStarted === 1 ? "" : "s"}`, result: renderResult(name, result, deps.maxResultChars) };
          if (result.stopReason === "cancelled") return { status: "killed" };
          return { status: "failed", detail: result.error ?? "unknown error" };
        }),
      };
    },
  });
  return { runId: String(run!.id), jobId, result: settled! };
}
