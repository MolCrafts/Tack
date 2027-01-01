import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { ActivityTracker, AGENT_ORDER, type AgentOrder, type AgentProfile, type Tokens } from "@tack/devkit";
import type { RunEngine, WorkflowEngine, WorkflowResult, Taps } from "../launch.js";
import type { Fact } from "../facts.js";
import type { WorkflowMeta } from "../loop/meta.js";
import type { Message } from "../loop/types.js";
import type { WorkflowEvents } from "../runs.js";
import { type Effort, effortFor, effortsOf } from "./effort.js";
import { workerPrompt } from "./prompt.js";
import { roleForPhase, type RoleStore } from "../roles.js";

const GO_ON =
  "Tack was stopped while you were at work, and is up again: go on with your task from where you were. Commands that were running then are gone; compute jobs you had submitted may have gone on. " +
  "Look first at what is there (git status and git log in your worktree, your files, your jobs), keep what is right, finish only what is missing, and then answer in the form the task asked for.";

const ONE_AGENT = "return await agent(args.prompt, args.options)";

type Info = { id: unknown; meta: WorkflowMeta };
interface Member {
  parent: Info;
  seq: number;
  item?: string;
  /** What its provider is to know (@tack/codex asks for it). */
  order: AgentOrder;
  /** True once a provider queried AGENT_ORDER (meaning it supports `heard` heartbeats). */
  claimed?: boolean;
  /** The provider's id of the conversation, the same after a restart. */
  conversation?: string;
  tokens?: Tokens;
}

/** An agent that was started: its conversation, and the provider that keeps it. */
export interface Worker {
  child: string;
  engine: string;
}

/** One agent the host asks: its answer follows `schema`. */
export interface AgentCall {
  label: string;
  phase: string;
  /** The item it works for; absent when it serves the whole run. */
  item?: string;
  prompt: string;
  schema: Record<string, unknown>;
  /** How hard it thinks, where the chief set it. */
  effort?: Effort;
  /** It inspects and changes nothing. */
  readOnly?: boolean;
  /** Rein, who reviews, does it (the subagent provider of that name), and not an agent of Spur. */
  by?: "rein";
  /** It works in a git worktree of its own. */
  worktree?: boolean;
  /** An existing worktree allocated by the host, never an answer from an agent. */
  cwd?: string;
  /** Go on in this agent's conversation, where it still opens, with these words; unsaid, it was cut off on this very step by a stop of Tack. */
  resume?: Worker & { say?: string };
  /** Hears which agent took the step, where its conversation can be gone on with. */
  started?(worker: Worker): void;
  /** Hears where its time and tokens went, where its provider tells. */
  profiled?(profile: AgentProfile): void;
}

export interface Steps {
  phase(title: string): void;
  log(message: string): void;
  signal: AbortSignal;
  runId: string;
}

export interface HostSteps extends Steps {
  /** Ask one agent; null when it ended without an answer. Any number may be asked at the same time. */
  call(request: AgentCall): Promise<unknown>;
  /** Tell the board something it is to know as data. */
  fact(fact: Fact): void;
  /** Who hears what the person tells the run while it is going; the answer goes back to them. */
  receive(listener: (message: Message) => string): void;
  /** Aborted when the run is to end once the steps under way have answered; it then calls `cancel`. */
  ending: AbortSignal;
  cancel(reason: string): void;
}

/** Each agent is a script of its own in DSH. Its events are passed on as those of one run, under the agent's number there; other workflows' stay as they are. */
export class SeriesEvents {
  private readonly events = new EventEmitter();
  private readonly members = new Map<string, Member>();

  constructor(
    ctx: WorkflowEvents,
    private readonly sandboxReaders = true,
    private readonly roles?: RoleStore,
  ) {
    const member = (info: Info) => this.members.get(info.meta.name);
    ctx.on("workflow/start", (info) => void (member(info) ?? this.events.emit("workflow/start", info)));
    ctx.on("workflow/end", (info, result) => void (member(info) ?? this.events.emit("workflow/end", info, result)));
    ctx.on("workflow/log", (info, message) => this.events.emit("workflow/log", member(info)?.parent ?? info, message));
    ctx.on("workflow/phase", (info, title) => this.events.emit("workflow/phase", member(info)?.parent ?? info, title));
    const forward = (event: string) => (info: Info, agent: object) => {
      const its = member(info);
      this.events.emit(event, its?.parent ?? info, its ? { ...agent, seq: its.seq, item: its.item, conversation: its.conversation, tokens: its.tokens } : agent);
    };
    ctx.on("workflow/agent-start", forward("workflow/agent-start"));
    ctx.on("workflow/agent-end", forward("workflow/agent-end"));
    // DSH's engine names a script's first agent "<name> child 1".
    (ctx as unknown as { on(event: string, listener: (label: string) => AgentOrder | undefined): unknown }).on(AGENT_ORDER, (label) => {
      const found = this.members.get(label.replace(/ child \d+$/, ""));
      if (found !== undefined) found.claimed = true;
      return found?.order;
    });
  }

  /** What the board and the followers listen to. */
  readonly taps = {
    on: (event: string, listener: Parameters<EventEmitter["on"]>[1]) => {
      this.events.on(event, listener);
      return () => void this.events.off(event, listener);
    },
  } as WorkflowEvents & Taps;

  /** An engine whose runs are `work`, done by this process. A run may ask at most `most` agents; one that is silent for `stallTimeoutMs` is stopped (0: never). */
  engine(native: WorkflowEngine, work: (steps: HostSteps) => Promise<unknown>, most = Infinity, stallTimeoutMs = 0): RunEngine {
    return {
      start: (request) => {
        const efforts = effortsOf(request.args);
        const id = randomUUID();
        const info = { id, meta: request.meta };
        const abort = new AbortController();
        const ending = new AbortController();
        let listener: ((message: Message) => string) | undefined;
        const signal = request.signal ? AbortSignal.any([abort.signal, request.signal]) : abort.signal;
        let count = 0;
        const call = async (step: AgentCall): Promise<unknown> => {
          signal.throwIfAborted();
          if (count >= most) throw new Error(`the run used up its ${most} agent calls; maxTotalAgents of the tack-spur plugin sets how many a run may make`);
          const seq = ++count;
          const name = `spur-${id}-${seq}`;
          const roleId = roleForPhase(step.phase);
          const role = roleId ? this.roles?.get(roleId) : undefined;
          const subagentProvider = step.by ?? (role?.provider || undefined) ?? request.subagentProvider;
          const engine = subagentProvider ?? "";
          const activity = new ActivityTracker();
          const member: Member = {
            parent: info,
            seq,
            item: step.item,
            order: {
              cwd: step.cwd,
              effort: step.effort ?? (role?.customized ? role.effort : undefined) ?? effortFor(step.phase, efforts),
              ...((step.readOnly || step.by === "rein") && { readOnly: this.sandboxReaders || "unsandboxed" }),
              // Another provider cannot open the conversation.
              ...(step.resume?.engine === engine && { resume: { conversation: step.resume.child, say: step.resume.say ?? GO_ON, ...(step.resume.say !== undefined && { counted: true }) } }),
              started: (child) => {
                member.conversation = child;
                step.started?.({ child, engine });
              },
              ...(stallTimeoutMs > 0 && { heard: activity.heard }),
              spent: (tokens) => (member.tokens = tokens),
              profiled: step.profiled,
            },
          };
          this.members.set(name, member);
          const stalled = new AbortController();
          const watchdog = stallTimeoutMs > 0 && setInterval(() => {
            // A provider that never asked for its order says nothing of what its agent does.
            if (!member.claimed || stalled.signal.aborted) return;
            const budget = activity.stalled(stallTimeoutMs);
            if (budget !== undefined) stalled.abort(new Error(`stalled: ${step.label} was silent for ${budget} ms`));
          }, Math.max(25, Math.min(stallTimeoutMs / 4, 30_000))).unref();
          try {
            const either = AbortSignal.any([signal, stalled.signal]);
            const child = native.start({
              parent: request.parent,
              subagentProvider,
              signal: either,
              maxTotalAgents: 1,
              meta: { name, description: step.phase, phases: [{ title: step.phase }] },
              args: { prompt: workerPrompt(step, role), options: { label: step.label, phase: step.phase, schema: step.schema } },
              script: ONE_AGENT,
            });
            const cancel = () => child.cancel(signal.aborted ? "spur run cancelled" : String(stalled.signal.reason));
            either.addEventListener("abort", cancel);
            if (either.aborted) cancel();
            const result = await child.result.finally(() => child.dispose());
            signal.throwIfAborted();
            stalled.signal.throwIfAborted();
            if (result.stopReason !== "completed") throw new Error(result.error ?? `${step.label} was ${result.stopReason}`);
            return result.value ?? null;
          } finally {
            clearInterval(watchdog || undefined);
            this.members.delete(name);
          }
        };
        const steps: HostSteps = {
          call,
          signal,
          runId: id,
          phase: (title) => this.events.emit("workflow/phase", info, title),
          log: (message) => this.events.emit("workflow/log", info, message),
          fact: (fact) => this.events.emit("workflow/fact", info, fact),
          receive: (one) => (listener = one),
          ending: ending.signal,
          cancel: (reason) => abort.abort(reason),
        };
        this.events.emit("workflow/start", info);
        const result = Promise.resolve()
          .then(async (): Promise<WorkflowResult> => {
            signal.throwIfAborted();
            const value = await work(steps);
            signal.throwIfAborted();
            return { value, stopReason: "completed", agentsStarted: count };
          })
          .catch((error: unknown): WorkflowResult => ({ value: undefined, stopReason: signal.aborted ? "cancelled" : "error", error: error instanceof Error ? error.message : String(error), agentsStarted: count }))
          .then((value) => {
            // Work that broke off may have left agents behind; nobody waits for them any more.
            abort.abort("the run ended");
            this.events.emit("workflow/end", info, value);
            return value;
          });
        return {
          id,
          meta: request.meta,
          result,
          cancel: (reason) => abort.abort(reason),
          end: () => ending.abort(),
          tell: (message) => {
            if (listener === undefined) throw new Error("this run is not ready to be told anything yet");
            return listener(message);
          },
          dispose: async () => void (await result),
        };
      },
    };
  }
}
