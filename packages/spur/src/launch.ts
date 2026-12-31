/**
 * Starts a spur run under a live agent, the way DSH's own `workflow` tool
 * starts one in the background: the run is an owned job (its settlement reaches the owner as a completion
 * notice, `job_output`/`job_kill` work on it), and its lifecycle is written
 * to the owner's session as the `tool-workflow/*` records, so DSH's
 * conversation node shows the run with its phases and members.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { TEARDOWN } from "@tack/devkit";
import type { WorkflowMeta } from "./loop/meta.js";
import type { Message } from "./loop/types.js";
import type { RunBoard, WorkflowEvents } from "./runs.js";

export interface WorkflowResult {
  value: unknown;
  stopReason: "completed" | "cancelled" | "error";
  error?: string;
  agentsStarted: number;
}

/** A run of DSH's engine. */
export interface WorkflowRun {
  readonly id: string;
  readonly result: Promise<WorkflowResult>;
  cancel(reason?: string): void;
  dispose(): Promise<void>;
}

/** A run of the loop. */
export interface LoopRun extends Omit<WorkflowRun, "dispose"> {
  /** Ends the run once the steps under way have answered. */
  end(): void;
  /** A decision or more work for a run that is going; returns what became of it. */
  tell(message: Message): string;
}

export interface RunRequest {
  meta: WorkflowMeta;
  args?: Record<string, unknown>;
  subagentProvider?: string;
  maxTotalAgents?: number;
  parent: Agent;
  signal?: AbortSignal;
}

/** Runs spur in this process (./core/engine.ts). */
export interface RunEngine {
  start(request: RunRequest): LoopRun;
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

type ToolCall = { callId: unknown; rootCallId?: unknown };

export interface Jobs {
  start(spec: {
    kind: string;
    label: string;
    owner: unknown;
    toolCall?: ToolCall;
    run(job: JobHandle): { cancel(reason?: string): void; done: Promise<{ status: string; detail?: string; result?: string }> };
  }): string;
}

/** The session-record slice: append one durable event. */
interface RecordSession {
  append(type: string, data: unknown): void;
}

export type Taps = WorkflowEvents;

export interface LaunchDeps {
  engine: RunEngine;
  /** Runs it as an owned job; without them the caller awaits `result`, and `signal` cancels the run. */
  jobs?: Jobs;
  board: RunBoard;
  maxResultChars: number;
}

export interface LaunchRequest extends RunRequest {
  subagentProvider: string;
  cwd: string;
  toolCall?: ToolCall;
}

/** The run started for a request, and the job that owns it, if one does. */
export interface Launched {
  runId: string;
  jobId?: string;
  result: Promise<WorkflowResult>;
}

const agents = (count: number) => `${count} agent${count === 1 ? "" : "s"}`;

export function renderResult(name: string, { stopReason, error, value, agentsStarted }: WorkflowResult, maxChars: number): string {
  if (stopReason !== "completed") return `workflow "${name}" ${stopReason === "cancelled" ? "was cancelled" : "failed"} (${agents(agentsStarted)}): ${error}`;
  const rendered = JSON.stringify(value, null, 2);
  const clipped = rendered.length > maxChars ? `${rendered.slice(0, maxChars)}\n… [truncated: ${rendered.length - maxChars} more characters]` : rendered;
  return `workflow "${name}" completed (${agents(agentsStarted)}).\nReturn value:\n${clipped}`;
}

/**
 * Routes the engine's per-run events to whoever follows that run: its job
 * ring and its owner's session records. One router per plugin.
 */
export class Followers {
  private readonly runs = new Map<string, { session?: RecordSession; job?: JobHandle }>();

  constructor(taps: Taps, private readonly logger: { warn(message: string): void }) {
    taps.on("workflow/phase", ({ id }, title) => {
      this.runs.get(id)?.job?.updateProgress(title);
      this.print(id, `▸ ${title}`);
    });
    taps.on("workflow/log", ({ id }, message) => this.print(id, message));
    taps.on("workflow/agent-start", ({ id }, { seq, label, phase, childId }) => {
      this.print(id, `agent #${seq} ${label} started`);
      this.record(id, "agent-start", { seq, label, phase, childId });
    });
    taps.on("workflow/agent-end", ({ id }, { seq, outcome }) => {
      this.print(id, `agent #${seq} ${outcome}`);
      this.record(id, "agent-end", { seq, outcome });
    });
  }

  follow(runId: string, name: string, session: RecordSession, job?: JobHandle): void {
    this.runs.set(runId, { session, job });
    this.record(runId, "run-start", { name });
  }

  finish(runId: string, stopReason: string): void {
    this.record(runId, "run-end", { stopReason });
    this.runs.delete(runId);
  }

  private print(runId: string, line: string): void {
    this.runs.get(runId)?.job?.append(`${line}\n`, { channel: "log" });
  }

  /** Append a record; the first failure stops recording this run (DSH's own rule), never the run. */
  private record(runId: string, what: string, data: object): void {
    const follower = this.runs.get(runId);
    try {
      follower?.session?.append(`tool-workflow/${what}`, { runId, ...data });
    } catch (error) {
      delete follower!.session;
      this.logger.warn(`tack-spur: stopped recording run ${runId} after tool-workflow/${what} failed: ${String(error)}`);
    }
  }
}

export function launch({ engine, jobs, board, maxResultChars }: LaunchDeps, followers: Followers, { signal, cwd, toolCall, ...request }: LaunchRequest): Launched {
  const { meta: { name }, parent, args, subagentProvider: provider } = request;
  const begin = (job?: JobHandle) => {
    // A job outlives the tool call it was started by.
    const run = engine.start({ ...request, signal: job === undefined ? signal : undefined });
    followers.follow(run.id, name, parent.session as unknown as RecordSession, job);
    board.adopt(run.id, { provider, sessionId: String(parent.session.id), cwd, args, jobId: job?.id }, run);
    const result = run.result.then((ended) => {
      followers.finish(run.id, ended.stopReason);
      return ended;
    });
    return { run, launched: { runId: run.id, jobId: job?.id, result } };
  };
  if (jobs === undefined) return begin().launched;
  let launched!: Launched;
  jobs.start({
    // The job kind names the session's Tack task (the tackTasks projection) and its right-sidebar tab.
    kind: "spur",
    label: name,
    owner: parent.id,
    toolCall,
    run: (job) => {
      const { run, launched: started } = begin(job);
      launched = started;
      return {
        cancel: (reason = "workflow job killed") => {
          if (TEARDOWN.includes(reason)) board.cutOff(run.id);
          else board.askedToEnd(run.id, reason);
          run.cancel(reason);
        },
        done: started.result.then((result) => {
          if (result.stopReason === "completed") return { status: "completed", detail: agents(result.agentsStarted), result: renderResult(name, result, maxResultChars) };
          return result.stopReason === "cancelled" ? { status: "killed" } : { status: "failed", detail: result.error };
        }),
      };
    },
  });
  return launched;
}
