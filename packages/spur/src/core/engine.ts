import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { AGENT_ORDER, type AgentOrder, type AgentProfile, type Tokens } from "@tack/devkit";
import type { RunEngine, WorkflowEngine, WorkflowResult, Taps } from "../launch.js";
import type { Fact } from "../facts.js";
import type { WorkflowMeta } from "../loop/meta.js";
import type { Message } from "../loop/types.js";
import type { WorkflowEvents } from "../runs.js";
import { type Effort, effortFor, effortsOf } from "./effort.js";
import type { Decide } from "./pipeline.js";
import { workerPrompt } from "./prompt.js";

const GO_ON =
  "Tack was stopped while you were at work, and is up again: go on with your task from where you were. Commands that were running then are gone; compute jobs you had submitted may have gone on. " +
  "Look first at what is there (git status and git log in your worktree, your files, your jobs), keep what is right, finish only what is missing, and then answer in the form the task asked for.";

const ONE_AGENT = "return await agent(args.prompt, args.options)";

/** The run asked as many agents as it may: no failure of the step that would have been next, and trying again is no use. */
export class BudgetSpent extends Error {
  constructor(most: number) {
    super(`the run used up its ${most} agent calls; maxTotalAgents of the tack-spur plugin sets how many a pipeline may make`);
    this.name = "BudgetSpent";
  }
}

type Info = { id: unknown; meta: WorkflowMeta };
interface Member {
  parent: Info;
  seq: number;
  item?: string;
  /** What its provider is to know (@tack/codex asks for it). */
  order: AgentOrder;
  /** True once a provider queried AGENT_ORDER (meaning it supports `heard` heartbeats). */
  claimed?: boolean;
  /** Stable provider conversation/thread id, shared across restarts when resumed. */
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
  /** Ask one read-only agent whose answer the caller cannot do without. */
  decide: Decide;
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

/** The host coordinates the trusted checks between DSH scripts. Forward their
 * real child identities to the existing board, session and job as a single
 * run, leaving other native workflows unchanged. */
export class SeriesEvents {
  private readonly events = new EventEmitter();
  private readonly members = new Map<string, Member>();

  constructor(ctx: WorkflowEvents, private readonly sandboxReaders = true) {
    ctx.on("workflow/start", (info) => {
      if (!this.member(info)) this.events.emit("workflow/start", info);
    });
    ctx.on("workflow/end", (info, result) => {
      if (!this.member(info)) this.events.emit("workflow/end", info, result);
    });
    ctx.on("workflow/log", (info, message) =>
      this.events.emit("workflow/log", this.member(info)?.parent ?? info, message),
    );
    ctx.on("workflow/phase", (info, title) =>
      this.events.emit("workflow/phase", this.member(info)?.parent ?? info, title),
    );
    // DSH's engine names a script's first agent "<name> child 1".
    (ctx as unknown as { on(event: string, listener: (label: string) => AgentOrder | undefined): unknown }).on(AGENT_ORDER, (label) => {
      const found = this.members.get(label.replace(/ child \d+$/, ""));
      if (found !== undefined) found.claimed = true;
      return found?.order;
    });
    ctx.on("workflow/agent-start", (info, agent) => this.forward("workflow/agent-start", info, agent));
    ctx.on("workflow/agent-end", (info, agent) => this.forward("workflow/agent-end", info, agent));
  }

  private member(info: Info) {
    return this.members.get(info.meta.name);
  }
  private forward(event: string, info: Info, agent: { seq: number }) {
    const member = this.member(info);
    this.events.emit(
      event,
      member?.parent ?? info,
      member
        ? {
            ...agent,
            seq: member.seq,
            ...(member.item !== undefined && { item: member.item }),
            ...(member.conversation !== undefined && { conversation: member.conversation }),
            ...(event === "workflow/agent-end" && member.tokens !== undefined && { tokens: member.tokens }),
          }
        : agent,
    );
  }

  // The event surface consumed by the existing RunBoard and Followers.
  readonly taps = {
    on: (event: string, listener: Parameters<EventEmitter["on"]>[1]) => {
      this.events.on(event, listener);
      return () => {
        this.events.off(event, listener);
      };
    },
  } as WorkflowEvents & Taps;

  /** An engine whose runs are `work`, done by this process. A run may ask at most `most` agents. */
  engine(native: WorkflowEngine, work: (steps: HostSteps) => Promise<unknown>, most = 48, stallTimeoutMs = 0): RunEngine {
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
          const allowed = request.maxTotalAgents ?? most;
          if (count >= allowed) throw new BudgetSpent(allowed);
          const seq = ++count;
          const name = "spur-" + id + "-" + seq;
          const provider = step.by ?? request.subagentProvider;
          const engine = provider ?? "";
          let lastEventAt = Date.now();
          let inCommand = 0;
          const callAbort = new AbortController();
          const callSignal = stallTimeoutMs > 0 ? AbortSignal.any([signal, callAbort.signal]) : signal;
          const member: Member = {
            parent: info,
            seq,
            ...(step.item !== undefined && { item: step.item }),
            order: {
              ...(step.cwd !== undefined && { cwd: step.cwd }),
              effort: step.effort ?? effortFor(step.phase, efforts),
              ...((step.readOnly === true || step.by === "rein") && { readOnly: this.sandboxReaders || ("unsandboxed" as const) }),
              // Another provider cannot open the conversation.
              ...(step.resume?.engine === engine && { resume: { conversation: step.resume.child, say: step.resume.say ?? GO_ON, ...(step.resume.say !== undefined && { counted: true as const }) } }),
              ...(step.started && {
                started: (child: string) => {
                  member.conversation = child;
                  step.started?.({ child, engine });
                },
              }),
              ...(stallTimeoutMs > 0 && {
                heard: (event) => {
                  lastEventAt = Date.now();
                  if (event.type === "command_start") inCommand += 1;
                  else if (event.type === "command") inCommand = Math.max(0, inCommand - 1);
                },
              }),
              spent: (tokens) => (member.tokens = tokens),
              ...(step.profiled !== undefined && { profiled: step.profiled }),
            },
          };
          this.members.set(name, member);
          let watchdog: ReturnType<typeof setInterval> | undefined;
          try {
            const child = native.start({
              parent: request.parent,
              ...(provider !== undefined && { subagentProvider: provider }),
              signal: callSignal,
              maxTotalAgents: 1,
              meta: { name, description: step.phase, phases: [{ title: step.phase }] },
              args: {
                prompt: workerPrompt(step),
                options: { label: step.label, phase: step.phase, schema: step.schema },
              },
              script: ONE_AGENT,
            });
            const cancel = () => child.cancel(callAbort.signal.aborted && !signal.aborted ? String(callAbort.signal.reason ?? "stalled") : "spur run cancelled");
            callSignal.addEventListener("abort", cancel, { once: true });
            if (callSignal.aborted) cancel();
            if (stallTimeoutMs > 0) {
              const checkEvery = Math.max(25, Math.min(Math.floor(stallTimeoutMs / 4), 30_000));
              watchdog = setInterval(() => {
                // Only enforce heartbeat stall timeouts for providers that actually consume AGENT_ORDER.
                // While a shell command (e.g. `molq job wait` or long build) is in flight, allow a 2h command-wait window.
                if (!member.claimed || callAbort.signal.aborted) return;
                const budget = inCommand > 0 ? Math.max(stallTimeoutMs * 4, 2 * 3_600_000) : stallTimeoutMs;
                if (Date.now() - lastEventAt > budget) {
                  callAbort.abort(new Error(`stalled: ${step.label} was silent for ${budget} ms`));
                }
              }, checkEvery);
              (watchdog as { unref?: () => void }).unref?.();
            }
            try {
              const result = await child.result;
              signal.throwIfAborted();
              if (callAbort.signal.aborted) {
                throw callAbort.signal.reason instanceof Error ? callAbort.signal.reason : new Error(`stalled: ${step.label} was silent for ${stallTimeoutMs} ms`);
              }
              if (result.stopReason !== "completed") throw new Error(result.error ?? `${step.label} was ${result.stopReason}`);
              return result.value ?? null;
            } finally {
              if (watchdog !== undefined) clearInterval(watchdog);
              callSignal.removeEventListener("abort", cancel);
              await child.dispose();
            }
          } finally {
            if (watchdog !== undefined) clearInterval(watchdog);
            this.members.delete(name);
          }
        };
        const decide: Decide = async ({ phase, prompt, schema, by }) => {
          const value = await call({ label: phase, phase, prompt, schema, readOnly: true, ...(by !== undefined && { by }) });
          if (value === null) throw new Error("No structured result from " + phase);
          return value;
        };
        const steps: HostSteps = {
          call,
          decide,
          signal,
          runId: id,
          phase: (title) => this.events.emit("workflow/phase", info, title),
          log: (message) => this.events.emit("workflow/log", info, message),
          fact: (fact) => this.events.emit("workflow/fact", info, fact),
          receive: (one) => {
            listener = one;
          },
          ending: ending.signal,
          cancel: (reason) => abort.abort(reason),
        };
        this.events.emit("workflow/start", info);
        const result = Promise.resolve()
          .then(async (): Promise<WorkflowResult> => {
            try {
              signal.throwIfAborted();
              const value = await work(steps);
              signal.throwIfAborted();
              return { value, stopReason: "completed", agentsStarted: count };
            } catch (error) {
              return {
                value: undefined,
                stopReason: signal.aborted ? "cancelled" : "error",
                error: error instanceof Error ? error.message : String(error),
                agentsStarted: count,
              };
            }
          })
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
          dispose: async () => {
            await result;
          },
        };
      },
    };
  }
}
