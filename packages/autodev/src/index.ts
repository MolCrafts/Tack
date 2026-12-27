/**
 * `tack-autodev`: autonomous development runs, as owned background jobs.
 *
 * The loop runs in this process (./loop/loop.ts): it decides which item gets
 * the next free place and keeps a journal, so a run that was cut off is
 * carried on. Each agent it asks is one small run of DeepSeek Harness's own
 * workflow engine (./core/engine.ts), on Tack's subagents (Codex by default).
 * Every run belongs to a session: the model's `autodev_run` call runs in its
 * own; a run started from the Autodev panel joins the open conversation;
 * `tack autodev run` opens a new session in its workspace (@tack/devkit). The
 * Autodev panel in Tack's browser UI follows every run.
 */
import { basename } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { realpathSync } from "node:fs";
import { loadConfig, Molq, molqClient } from "@tack/compute";
import { agentOf, projectDir, REVIEW_SERVICE, type Reviewer, sessionCwd } from "@tack/devkit";
import { deployments, planFor } from "./core/config.js";
import { stages } from "./core/pipeline.js";
import { Extensions, EXTENSIONS_SERVICE } from "./core/extensions.js";
import { SeriesEvents } from "./core/engine.js";
import { runSeries } from "./core/series.js";
import type { Compute } from "./benchmark/execute.js";
import { ASK_GPUS, gpuBudget, withGpus } from "./gpus.js";
import { parseConfig, providers, type Workflows } from "./host.js";
import { every, pulse } from "./pulse.js";
import { Followers, type Jobs, launch, type LaunchDeps, renderResult, type Taps, type WorkflowEngine } from "./launch.js";
import { RunBoard, type WorkflowEvents } from "./runs.js";
import { labRecorder } from "./record.js";
import { reportRuns } from "./footage.js";
import { fileBoardStore, journalDirectory } from "./persist.js";
import { repository } from "./loop/git.js";
import { trunk } from "./loop/trunk.js";
import { hasJournal, Journal } from "./loop/journal.js";
import { runLoop } from "./loop/loop.js";
import { finisher } from "./loop/finish.js";
import { LOOP } from "./loop/meta.js";
import { AGENTS, type Args } from "./loop/settings.js";
import { setTimeout as sleep } from "node:timers/promises";
import { carryOn, type Resumer, resumeInterrupted } from "./resume.js";
import { mountAutodevWeb, type AutodevWebContext } from "./web.js";

export { Extensions, EXTENSIONS_SERVICE } from "./core/extensions.js";
export type { GapSource, Gap } from "./discovery/gaps.js";
export type { Strategy, Context as StrategyContext } from "./strategies/patch.js";
export type { Patch, Edit } from "./core/repository.js";
export type { Deployment } from "./core/config.js";
export type { Pipeline, Decision } from "./core/pipeline.js";
export const name = "tack-autodev";
export const inject = ["tools", "workflowEngine"];

/** Minutes between two reports a run gives of itself. */
const REPORT_EVERY = 15;

/** Tack's `tack run` command-line service (`@tack/plugins/headless-startup`), present only in a headless run. */
const HEADLESS_SERVICE = "headlessStartup";

export { LOOP } from "./loop/meta.js";
export { JUDICIOUS_NOTE, workerPrompt } from "./core/prompt.js";
export { RunBoard } from "./runs.js";
export { describeWorkflow, parseConfig, providers, type Workflows, type WorkflowsConfig } from "./host.js";

type Context = WorkflowEvents & Taps & Partial<AutodevWebContext> & {
  tools: { register(definition: unknown): () => void };
  workflowEngine: WorkflowEngine;
  provide?(name: string, service: Extensions):unknown;
  get(name: string): unknown;
  effect(execute: () => () => void, label?: string): void;
  logger: { warn(message: string): void; info(message: string): void };
};

interface ToolExec {
  signal: AbortSignal;
  agent?: Agent;
  callId?: unknown;
  rootCallId?: unknown;
  parent?: unknown;
}

export function apply(ctx: Context, rawConfig: unknown): void {
  const config = parseConfig(rawConfig);
  const adapters = deployments((rawConfig as { adapters?: unknown } | undefined)?.adapters);
  const events = new SeriesEvents(ctx);
  const extensions = new Extensions();
  ctx.provide?.(EXTENSIONS_SERVICE, extensions);
  // Runs started here are also recorded in the session's workspace (molab format); DSH's workspaces are read at each run.
  const workspaceDirs = (): string[] => {
    try {
      return (ctx.get("workspaceRegistry") as { list(): { path: string }[] } | undefined)?.list().map((workspace) => workspace.path) ?? [];
    } catch {
      return [];
    }
  };
  const board = new RunBoard(undefined, labRecorder(workspaceDirs), config.persist ? fileBoardStore(undefined, (message) => ctx.logger.warn(`tack-autodev: ${message}`)) : undefined);
  board.listen(events.taps);
  reportRuns(events.taps, (id) => board.get(id));
  ctx.effect(() => () => board.flush(), "tack-autodev: keep the board");
  const followers = new Followers(events.taps, ctx.logger);
  const deps: Omit<LaunchDeps, "engine"> = { jobs: () => ctx.get("jobs") as Jobs | undefined, board, logger: ctx.logger, maxResultChars: config.maxResultChars };

  // One entry per model request of a worker, from its provider (@tack/codex): was it served?
  const traffic = { served: 0, lost: 0 };
  (ctx as unknown as { on(event: string, listener: (served: boolean) => void): unknown }).on("tack/model-request", (served) => void (served ? (traffic.served += 1) : (traffic.lost += 1)));
  /** Two runs in one checkout would merge past each other and share its worktrees. */
  const working = new Map<string, string>();

  const workflows: Workflows = {
    board,
    run(request) {
      const cwd = sessionCwd((service) => ctx.get(service), request.parent);
      const adapter =
        request.args?.pipeline === undefined ? undefined : adapters.find((d) => d.checkout === realpathSync(cwd));
      const plan = request.args?.pipeline === undefined ? undefined : planFor(request.args, adapter);
      const meta = plan
        ? {
            ...LOOP,
            description: "AutoDev " + plan.pipeline.join(" → "),
            phases: adapter
              ? stages(plan.pipeline, plan.review, !!plan.resumeFrom)
              : ["Discovery", "Research", "Summary"].map((title) => ({ title })),
          }
        : LOOP;
      const place = realpathSync(cwd);
      const other = plan === undefined ? working.get(place) : undefined;
      if (other !== undefined) throw new Error(`run ${other} is already at work in ${cwd}: give it the work (tack autodev add ${other} --args-file items.json), or end it and carry it on with new args (tack autodev resume)`);
      const gpus = gpuBudget(request.args);
      // A run that is carried on was asked when it began.
      if (gpus === "unasked" && request.resume === undefined) throw new Error(ASK_GPUS);
      const journals = config.persist ? journalDirectory() : undefined;
      if (request.resume !== undefined && (journals === undefined || !hasJournal(journals, request.resume))) throw new Error(`run ${request.resume} left no journal to carry on from; start a new run: its ledger says where the work stands`);
      const engine = plan
        ? events.engine(ctx.workflowEngine, (steps) =>
            runSeries(steps, cwd, plan, adapter, {
              sessionId: String(request.parent.session.id),
              ...extensions.resolve(adapter?.extensions),
              compute: ctx.get("tackCompute") as Compute | undefined,
              reviewer: ctx.get(REVIEW_SERVICE) as Reviewer | undefined,
            }),
          )
        : events.engine(ctx.workflowEngine, async (steps) => {
            // Ledger, evidence and worktrees go here (loop/settings.ts, core/prompt.ts).
            projectDir(cwd, "autodev");
            const journal = Journal.open(steps.runId, { dir: journals, from: request.resume, args: request.args });
            const args = request.args as Args | undefined;
            const machine = new Molq(loadConfig);
            const clusters = args?.compute?.clusters ?? [];
            const minutes = args?.report_every ?? REPORT_EVERY;
            const quiet = every(minutes, async () => {
              const states = (["running", "queued"] as const).map(async (state) => (await Promise.all(clusters.map((cluster) => machine.jobs(cluster, state)))).reduce((sum, n) => sum + n, 0));
              const gpu = clusters.length === 0 ? undefined : await Promise.all(states).then(([running, queued]) => ({ running: running!, queued: queued! }), () => undefined);
              const view = board.get(steps.runId);
              if (view !== undefined) steps.log(pulse(view, args?.agents ?? AGENTS, minutes, gpu));
            });
            try {
              if (typeof gpus === "number" && request.resume === undefined) await machine.setGpuBudget(gpus);
              const molq = await molqClient(loadConfig());
              return await runLoop(steps, {
                args,
                molq,
                journal,
                repository: repository(cwd),
                checkout: basename(cwd),
                finisher: finisher(cwd, molq),
                ...(args?.merge && { trunk: (names: { target: string; prefix: string }) => trunk(cwd, args.merge!, names, steps.signal) }),
                traffic: () => ({ ...traffic }),
                maxCalls: config.maxTotalAgents,
                wait: (ms, signal) => sleep(ms, undefined, { signal }),
              });
            } finally {
              quiet();
              journal.close();
            }
          }, Infinity);
      const provider = request.provider?.trim() || config.provider;
      const known = providers((service) => ctx.get(service));
      if (known.length > 0 && !known.includes(provider)) throw new Error(`subagent provider "${provider}" is not mounted here; available: ${known.join(", ")}`);
      const launched = launch({ ...deps, engine }, followers, {
        meta,
        ...(adapter && { labRoot: adapter.labRoot }),
        ...(request.args !== undefined && { args: request.args }),
        provider,
        ...(plan && config.maxTotalAgents !== undefined && { maxTotalAgents: config.maxTotalAgents }),
        parent: request.parent,
        cwd,
        ...(request.toolCall !== undefined && { toolCall: request.toolCall }),
        ...(request.background !== undefined && { background: request.background }),
        ...(request.signal !== undefined && { signal: request.signal }),
      });
      if (plan === undefined) {
        working.set(place, launched.runId);
        const free = () => void working.delete(place);
        launched.result.then(free, free);
      }
      if (config.resumeOnStart && !plan && launched.jobId !== undefined) void launched.result.then(({ stopReason }) => stopReason === "error" && again(launched.runId));
      return { ...launched, provider, name: meta.name };
    },
  };
  const resumer: Resumer = { board, workflows, agentOf: (sessionId) => agentOf<Agent>((service) => ctx.get(service), sessionId), journals: config.persist ? journalDirectory() : undefined, logger: ctx.logger };
  // An error ended the run: whatever was wrong gets a minute to pass. Stopped before that, Tack does it on its next start.
  const pauses = new Set<ReturnType<typeof setTimeout>>();
  const again = (id: string): void => {
    board.cutOff(id);
    const pause = setTimeout(() => {
      pauses.delete(pause);
      void carryOn(resumer, id);
    }, 60_000);
    pauses.add(pause);
  };
  ctx.effect(() => () => {
    for (const pause of pauses) clearTimeout(pause);
  }, "tack-autodev: carry on interrupted runs");
  // Only `tack web` has sessions, and the web app comes up after the plugins that open them and run their agents.
  if (!config.resumeOnStart) for (const { id } of board.interrupted) board.notResumed(id, "resumeOnStart is off");
  else ctx.inject?.(["sessionController", "subagents", "webApp"], () => void resumeInterrupted(resumer));

  const run = defineTool({
    name: "autodev_run",
    description:
      "For independently verified runs set args.pipeline to [dev], [opt] or [dev,opt], target, target_branch, goal, compute and deliver (local or pr). Optional review=superagent requests a separate read-only review. Unconfigured projects return a researched gap only. Without pipeline, run the classic loop on DSH's workflow engine: it finds capability, backend and speed gaps of a target against a reference (oracle), understands and optimizes the algorithm, implements it on CPU, CUDA and other backends with compute submitted through molq, compares every backend with the oracle and CPU, optimizes, then merges or opens a PR labelled for @tack/superagent, and cleans up. Each agent() runs on a Tack subagent (`provider`, default from config, normally codex). Under tack web it runs as a background job of this session: this returns the job id at once, the return value arrives with the completion notice; follow it with job_output, stop it with job_kill. Under tack run it waits and returns the value. The person follows phases and agents in the conversation and in the Autodev panel. Pass autodev's documented `args` (target, goal, oracle, compute, ...).",
    parameters: {
      args: { type: "object", additionalProperties: true, description: "autodev's arguments, read by the loop as its `args` global (target, goal, oracle, build, test, compute, ...)." },
      agents: { type: "integer", description: "How many agents work at the same time. Set it when the user names a number or a scale, to that number (\"about a hundred agents\": 100). Leave it out when they say nothing: the default is 16." },
      gpu_budget: { type: "integer", description: "How many GPUs may be in use at the same time. Ask the person before you start a run, every time; never guess it. molq holds all GPU jobs of this machine to it." },
      provider: { type: "string", description: "Subagent provider for agent() calls that name none: codex, claude-code, spawn, ..." },
      background: { type: "boolean", description: "Run as a background job (default under tack web). A headless `tack run` waits for the run instead, since it exits when the turn ends." },
    },
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] },
    execute: async (args: { args?: Record<string, unknown>; agents?: number; gpu_budget?: number; provider?: string; background?: boolean }, exec: ToolExec) => {
      if (exec.agent === undefined) throw new Error("autodev_run needs a calling agent");
      // A headless run (`tack run`) ends with its turn and keeps only subagent children alive, never jobs: wait there.
      const background = args.background ?? ctx.get(HEADLESS_SERVICE) === undefined;
      const given = { ...args.args, ...(args.agents !== undefined && { agents: args.agents }) };
      const started = workflows.run({
        background,
        signal: exec.signal,
        args: args.gpu_budget === undefined ? given : withGpus(given, args.gpu_budget),
        ...(args.provider !== undefined && { provider: args.provider }),
        parent: exec.agent,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
      });
      if (started.jobId === undefined) {
        const result = await started.result;
        return { text: renderResult(started.name, result, config.maxResultChars), runId: started.runId } as never;
      }
      return {
        text: `autodev started in the background as job ${started.jobId} on provider ${started.provider}. Its return value arrives with the completion notice; check on it with job_output, stop it with job_kill.`,
        runId: started.runId,
        jobId: started.jobId,
      } as never;
    },
  } as never);

  const disposers = [ctx.tools.register(run)];
  ctx.effect(() => () => {
    for (const dispose of disposers) dispose();
  }, "tack-autodev: tools");
  if (ctx.inject !== undefined) mountAutodevWeb(ctx as Context & AutodevWebContext, { workflows, config, get: (service) => ctx.get(service) });
}
