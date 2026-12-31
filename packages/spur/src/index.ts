/**
 * `tack-spur`: autonomous development runs, as owned background jobs.
 *
 * The loop runs in this process (./loop/loop.ts): it decides which item gets
 * the next free place and keeps a journal, so a run that was cut off is
 * carried on. Each agent it asks is one small run of DeepSeek Harness's own
 * workflow engine (./core/engine.ts), on Tack's subagents (Codex by default).
 * Every run belongs to a session: the model's `spur_run` call runs in its
 * own; a run started from the Spur panel joins the open conversation;
 * `tack spur run` opens a new session in its workspace (@tack/devkit). The
 * Spur panel in Tack's browser UI follows every run.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadConfig, Molq, molqClient } from "@tack/compute";
import { agentOf, projectDir, sessionCwd } from "@tack/devkit";
import { openBacklog } from "./backlog/backlog.js";
import { local } from "./backlog/local.js";
import { checkoutOf, clash, type Place, placeOf } from "./checkout.js";
import { deployments, mostCalls, planFor } from "./core/config.js";
import { stages } from "./core/pipeline.js";
import { Extensions, EXTENSIONS_SERVICE } from "./core/extensions.js";
import { SeriesEvents } from "./core/engine.js";
import { runSeries } from "./core/series.js";
import type { Compute } from "./benchmark/execute.js";
import { ASK_GPUS, gpuBudget, withGpus } from "./gpus.js";
import { needRein, parseConfig, providers, type Workflows } from "./host.js";
import { every, pulse } from "./pulse.js";
import { Followers, type Jobs, launch, type LaunchDeps, renderResult, type Taps, type WorkflowEngine } from "./launch.js";
import { RunBoard, type WorkflowEvents } from "./runs.js";
import { labRecorder } from "./record.js";
import { reportRuns } from "./footage.js";
import { fileBoardStore, journalDirectory } from "./persist.js";
import { repository } from "./loop/git.js";
import { trunk } from "./loop/trunk.js";
import { hasJournal, Journal } from "./loop/journal.js";
import { isFatalMessage } from "./loop/errors.js";
import { runLoop } from "./loop/loop.js";
import { finisher } from "./loop/finish.js";
import { LOOP } from "./loop/meta.js";
import { type Args, readSettings } from "./loop/settings.js";
import { type ClusterStatus, reportsTraffic, type Traffic } from "./loop/throttle.js";
import { setTimeout as sleep } from "node:timers/promises";
import { carryOn, type Resumer, resumeInterrupted } from "./resume.js";
import { mountSpurWeb, type SpurWebContext } from "./web.js";

export { Extensions, EXTENSIONS_SERVICE } from "./core/extensions.js";
export type { GapSource, Gap } from "./discovery/gaps.js";
export type { Strategy, Context as StrategyContext } from "./strategies/patch.js";
export type { Patch, Edit } from "./core/repository.js";
export type { Deployment } from "./core/config.js";
export type { Pipeline, Decision } from "./core/pipeline.js";
const SPUR_VERSION = (createRequire(import.meta.url)("../package.json") as { version?: string }).version;

export const name = "tack-spur";
export const inject = ["tools", "workflowEngine"];

declare const __SPUR_REVISION__: string | null;
const runtime = { revision: typeof __SPUR_REVISION__ === "string" ? __SPUR_REVISION__ : null, process: randomUUID(), started: performance.timeOrigin };

/** Tack's `tack run` command-line service (`@tack/plugins/headless-startup`), present only in a headless run. */
const HEADLESS_SERVICE = "headlessStartup";

export { LOOP } from "./loop/meta.js";
export { JUDICIOUS_NOTE, workerPrompt } from "./core/prompt.js";
export { RunBoard } from "./runs.js";
export { describeWorkflow, parseConfig, providers, type Workflows, type WorkflowsConfig } from "./host.js";

type Context = WorkflowEvents & Taps & Partial<SpurWebContext> & {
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
  const events = new SeriesEvents(ctx, config.sandboxReaders);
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
  const warn = (message: string): void => ctx.logger.warn(`tack-spur: ${message}`);
  const board = new RunBoard(undefined, labRecorder(workspaceDirs, warn), config.persist ? fileBoardStore(undefined, warn) : undefined, warn);
  board.listen(events.taps);
  reportRuns(events.taps, (id) => board.get(id));
  ctx.effect(() => () => board.flush(), "tack-spur: keep the board");
  const followers = new Followers(events.taps, ctx.logger);
  const deps: Omit<LaunchDeps, "engine"> = { jobs: () => ctx.get("jobs") as Jobs | undefined, board, logger: ctx.logger, maxResultChars: config.maxResultChars };

  // Model request counter fed by provider (`@tack/codex`). When a single run is active, it gets exact model-level
  // traffic; when multiple runs share the process, `pace()` falls back to per-run `calls.traffic()` to avoid cross-run pollution.
  const activeTraffic = new Set<Traffic>();
  (ctx as unknown as { on(event: string, listener: (served: boolean) => void): unknown }).on("tack/model-request", (served) => {
    if (activeTraffic.size !== 1) return;
    for (const bucket of activeTraffic) {
      if (served) bucket.served += 1;
      else bucket.lost += 1;
    }
  });
  /** What each live run of the loop holds, by its id. */
  const working = new Map<string, Place>();

  const workflows: Workflows = {
    board,
    run(request) {
      const workspace = sessionCwd((service) => ctx.get(service), request.parent);
      // The session may be in a subdirectory: the run is the project's.
      const checkout = checkoutOf(workspace);
      const cwd = checkout.root;
      const changing = request.args?.chief_change !== undefined;
      if (changing && request.args?.pipeline !== undefined) throw new Error("chief_change needs a classic run");
      const adapter =
        request.args?.pipeline === undefined ? undefined : adapters.find((d) => d.checkout === cwd || d.checkout === realpathSync(workspace));
      const plan = request.args?.pipeline === undefined ? undefined : planFor(request.args, adapter);
      if (changing || (plan?.review ?? request.args?.review !== false)) needRein((service) => ctx.get(service), changing);
      const meta = plan
        ? {
            ...LOOP,
            description: "Spur " + plan.pipeline.join(" → "),
            phases: adapter
              ? stages(plan.pipeline, plan.review, !!plan.resumeFrom)
              : ["Discovery", "Research", "Summary"].map((title) => ({ title })),
          }
        : LOOP;
      const place = placeOf(checkout, request.args);
      const other = plan === undefined ? [...working].find(([, one]) => clash(one, place)) : undefined;
      if (other !== undefined) {
        const [id, its] = other;
        const instead = its.root === cwd ? "" : `. A run in another worktree of the same repository needs a target_branch and a branch_prefix of its own (that one has ${its.target ?? "no branch"} and ${its.prefix})`;
        throw new Error(`run ${id} is already at work in ${its.root}: give it the work (tack spur add ${id} --args-file items.json), or end it and carry it on with new args (tack spur resume)${instead}`);
      }
      const gpus = gpuBudget(request.args);
      // A run that is carried on was asked when it began.
      if (gpus === "unasked" && request.resume === undefined) throw new Error(ASK_GPUS);
      const journals = config.persist ? journalDirectory() : undefined;
      if (request.resume !== undefined && (journals === undefined || !hasJournal(journals, request.resume))) throw new Error(`run ${request.resume} left no journal to carry on from; start a new run: its ledger says where the work stands`);
      const provider = request.provider?.trim() || config.provider;
      const known = providers((service) => ctx.get(service));
      if (changing && (!journals || provider !== "codex" || !known.includes(provider) || ctx.get(HEADLESS_SERVICE) !== undefined)) throw new Error("chief_change needs tack web with persistent journals, codex and rein");
      if (known.length > 0 && !known.includes(provider)) throw new Error(`subagent provider "${provider}" is not mounted here; available: ${known.join(", ")}`);
      const engine = plan
        ? events.engine(ctx.workflowEngine, (steps) =>
            runSeries(steps, cwd, plan, adapter, {
              sessionId: String(request.parent.session.id),
              ...extensions.resolve(adapter?.extensions),
              compute: ctx.get("tackCompute") as Compute | undefined,
            }),
            mostCalls(plan, adapter),
            config.stallTimeoutMs,
          )
        : events.engine(ctx.workflowEngine, async (steps) => {
            // Ledger, evidence and worktrees go here (loop/settings.ts, core/prompt.ts).
            const home = projectDir(cwd, "spur");
            const journal = Journal.open(steps.runId, {
              dir: journals,
              from: request.resume,
              args: request.args,
              ...(SPUR_VERSION !== undefined && { appVersion: SPUR_VERSION }),
              cwd,
              provider,
              sessionId: String(request.parent.session.id),
            });
            const machine = new Molq(loadConfig);
            const runTraffic: Traffic = { served: 0, lost: 0 };
            if (reportsTraffic(provider)) activeTraffic.add(runTraffic);
            let quiet = () => undefined as void;
            try {
              const budget = request.resume === undefined ? gpus : request.gpus;
              if (typeof budget === "number") await machine.setGpuBudget(budget);
              const molq = await molqClient(loadConfig());
              const settings = readSettings(request.args as Args | undefined, molq, checkout);
              const { clusters, agents, reportEvery, merge } = settings;
              const backlog = await openBacklog((request.args as Args | undefined)?.backlog, {
                // One run at a time has this checkout and prefix: it is the same one when it is carried on.
                owner: createHash("sha256").update([hostname(), checkout.key, place.prefix].join("\n")).digest("hex").slice(0, 8),
                dir: join(home, "backlog.git"),
                target: place.target ?? "",
                objects: join(checkout.common, "objects"),
                project: checkout.common,
                signal: steps.signal,
              });
              if (backlog !== local) steps.log(`backlog: ${backlog.name}`);
              quiet = every(reportEvery, async () => {
                const states = (["running", "queued"] as const).map(async (state) => (await Promise.all(clusters.map((cluster) => machine.jobs(cluster, state)))).reduce((sum, n) => sum + n, 0));
                const jobs = clusters.length === 0 ? undefined : await Promise.all(states).then(([running, queued]) => ({ running: running!, queued: queued! }), () => undefined);
                const view = board.get(steps.runId);
                if (view !== undefined) steps.log(pulse(view, agents, reportEvery, jobs));
              });
              const clusterLoad =
                clusters.length === 0
                  ? undefined
                  : async (): Promise<Record<string, ClusterStatus>> => {
                      const sizes = await machine.capacities().catch(() => new Map<string, { cpus: number; memoryGib?: number }>());
                      const entries = await Promise.all(
                        clusters.map(async (cluster): Promise<[string, ClusterStatus]> => {
                          try {
                            const [running, queued] = await Promise.all([machine.jobs(cluster, "running"), machine.jobs(cluster, "queued")]);
                            return [cluster, { running, queued, open: true, ...sizes.get(cluster) }];
                          } catch {
                            return [cluster, { running: 0, queued: 0, open: false }];
                          }
                        }),
                      );
                      return Object.fromEntries(entries);
                    };
              const measures = () => {
                const view = board.get(steps.runId);
                return view === undefined ? undefined : pulse(view, agents, reportEvery || 60);
              };
              return await runLoop(steps, {
                measures,
                ...(changing && { runtime }),
                settings,
                backlog,
                journal,
                cwd,
                repository: repository(cwd),
                finisher: finisher(cwd, molq),
                ...(merge && { trunk: (names: Parameters<typeof trunk>[2]) => trunk(cwd, merge, names, steps.signal) }),
                ...(reportsTraffic(provider) && { traffic: () => (activeTraffic.size === 1 ? { ...runTraffic } : undefined) }),
                ...(clusterLoad !== undefined && { clusterLoad }),
                maxCalls: config.maxTotalAgents,
                wait: (ms, signal) => sleep(ms, undefined, { signal }),
              });
            } finally {
              activeTraffic.delete(runTraffic);
              quiet();
              journal.close();
            }
          }, Infinity, config.stallTimeoutMs);
      const launched = launch({ ...deps, engine }, followers, {
        meta,
        ...(adapter && { labRoot: adapter.labRoot }),
        ...(request.args !== undefined && { args: request.args }),
        provider,
        ...(plan && config.maxTotalAgents !== undefined && { maxTotalAgents: config.maxTotalAgents }),
        parent: request.parent,
        cwd: workspace,
        ...(request.toolCall !== undefined && { toolCall: request.toolCall }),
        ...(request.background !== undefined && { background: request.background }),
        ...(request.signal !== undefined && { signal: request.signal }),
      });
      if (plan === undefined) {
        working.set(launched.runId, place);
        const free = () => void working.delete(launched.runId);
        launched.result.then(free, free);
      }
      if (config.resumeOnStart && !plan && launched.jobId !== undefined) {
        void launched.result.then(({ stopReason, error }) => stopReason === "error" && !isFatalMessage(error) && again(launched.runId));
      }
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
  }, "tack-spur: carry on interrupted runs");
  // Only `tack web` has sessions, and the web app comes up after the plugins that open them and run their agents.
  if (!config.resumeOnStart) for (const { id } of board.interrupted) board.notResumed(id, "resumeOnStart is off");
  else ctx.inject?.(["sessionController", "subagents", "webApp"], () => void resumeInterrupted(resumer));

  const run = defineTool({
    name: "spur_run",
    description:
      "For independently verified runs set args.pipeline to [dev], [opt] or [dev,opt], target, target_branch, goal, compute and deliver (local or pr). Optional review=rein has Rein review the verified commit before it is delivered. Unconfigured projects return a researched gap only. Without pipeline, run the classic loop on DSH's workflow engine: it finds capability, backend and speed gaps of a target against a reference (oracle), understands and optimizes the algorithm, implements it on CPU, CUDA and other backends with compute submitted through molq, compares every backend with the oracle and CPU, optimizes, then merges or opens a PR labelled for @tack/rein, and cleans up. Each agent() runs on a Tack subagent (`provider`, default from config, normally codex). Under tack web it runs as a background job of this session: this returns the job id at once, the return value arrives with the completion notice; follow it with job_output, stop it with job_kill. Under tack run it waits and returns the value. The person follows phases and agents in the conversation and in the Spur panel. Pass spur's documented `args` (target, goal, oracle, compute, ...).",
    parameters: {
      args: { type: "object", additionalProperties: true, properties: {
        chief_change: {
          type: "object", additionalProperties: false,
          description: "Classic only. Authorize the chief to edit Spur with tests, check, obtain Rein approval and advance an unoccupied local Tack branch. Never push.",
          properties: { checkout: { type: "string", required: true }, branch: { type: "string", required: true }, check: { type: "string", required: true } },
        },
      }, description: "spur's arguments, read by the loop as its `args` global (target, goal, oracle, build, test, compute, ...)." },
      agents: { type: "integer", description: "How many agents work at the same time. Set it when the user names a number or a scale, to that number (\"about a hundred agents\": 100). Leave it out when they say nothing: the default is 16." },
      gpu_budget: { type: "integer", description: "How many GPUs may be in use at the same time. Ask the person before you start a run, every time; never guess it. molq holds all GPU jobs of this machine to it." },
      provider: { type: "string", description: "Subagent provider for agent() calls that name none: codex, claude-code, spawn, ..." },
      background: { type: "boolean", description: "Run as a background job (default under tack web). A headless `tack run` waits for the run instead, since it exits when the turn ends." },
    },
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] },
    execute: async (args: { args?: Record<string, unknown>; agents?: number; gpu_budget?: number; provider?: string; background?: boolean }, exec: ToolExec) => {
      if (exec.agent === undefined) throw new Error("spur_run needs a calling agent");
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
        text: `spur started in the background as job ${started.jobId} on provider ${started.provider}. Its return value arrives with the completion notice; check on it with job_output, stop it with job_kill.`,
        runId: started.runId,
        jobId: started.jobId,
      } as never;
    },
  } as never);

  const disposers = [ctx.tools.register(run)];
  ctx.effect(() => () => {
    for (const dispose of disposers) dispose();
  }, "tack-spur: tools");
  if (ctx.inject !== undefined) mountSpurWeb(ctx as Context & SpurWebContext, { workflows, config, get: (service) => ctx.get(service) });
}
