import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { WorkflowMeta } from "../catalog.js";
import { compatScript } from "../compat.js";
import type { WorkflowEngine, WorkflowResult, Taps } from "../launch.js";
import type { WorkflowEvents } from "../runs.js";
import type { Decide } from "./pipeline.js";

type Info = { id: unknown; meta: WorkflowMeta };
interface Member {
  parent: Info;
  seq: number;
}
export interface Steps {
  decide: Decide;
  phase(title: string): void;
  log(message: string): void;
  signal: AbortSignal;
  runId: string;
}

/** The host coordinates the trusted checks between DSH scripts. Forward their
 * real child identities to the existing board, session and job as a single
 * run, leaving other native workflows unchanged. */
export class SeriesEvents {
  private readonly events = new EventEmitter();
  private readonly members = new Map<string, Member>();

  constructor(ctx: WorkflowEvents) {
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
    ctx.on("workflow/agent-start", (info, agent) => this.forward("workflow/agent-start", info, agent));
    ctx.on("workflow/agent-end", (info, agent) => this.forward("workflow/agent-end", info, agent));
  }

  private member(info: Info) {
    return this.members.get(info.meta.name);
  }
  private forward(event: string, info: Info, agent: { seq: number }) {
    const member = this.member(info);
    this.events.emit(event, member?.parent ?? info, member ? { ...agent, seq: member.seq } : agent);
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

  engine(native: WorkflowEngine, work: (steps: Steps) => Promise<unknown>): WorkflowEngine {
    return {
      start: (request) => {
        const id = randomUUID();
        const info = { id, meta: request.meta };
        const abort = new AbortController();
        const signal = request.signal ? AbortSignal.any([abort.signal, request.signal]) : abort.signal;
        let count = 0;
        const decide: Decide = async (step) => {
          signal.throwIfAborted();
          if (count >= (request.maxTotalAgents ?? 48)) throw new Error("AutoDev agent budget exhausted");
          const seq = ++count;
          const name = "autodev-" + id + "-" + seq;
          this.members.set(name, { parent: info, seq });
          try {
            const child = native.start({
              ...request,
              signal,
              maxTotalAgents: 1,
              meta: { name, description: step.phase, phases: [{ title: step.phase }] },
              args: step,
              script: compatScript(
                'return await agent(args.prompt, {phase:args.phase,label:args.phase,capability_mode:"read-only",schema:args.schema})',
              ),
            });
            const cancel = () => child.cancel("AutoDev series cancelled");
            signal.addEventListener("abort", cancel, { once: true });
            if (signal.aborted) cancel();
            try {
              const result = await child.result;
              signal.throwIfAborted();
              if (result.stopReason !== "completed" || result.value == null)
                throw new Error(result.error ?? "No structured result from " + step.phase);
              return result.value;
            } finally {
              signal.removeEventListener("abort", cancel);
              await child.dispose();
            }
          } finally {
            this.members.delete(name);
          }
        };
        const steps: Steps = {
          decide,
          signal,
          runId: id,
          phase: (title) => this.events.emit("workflow/phase", info, title),
          log: (message) => this.events.emit("workflow/log", info, message),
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
            this.events.emit("workflow/end", info, value);
            return value;
          });
        return {
          id,
          meta: request.meta,
          result,
          cancel: (reason) => abort.abort(reason),
          dispose: async () => {
            await result;
          },
        };
      },
    };
  }
}
