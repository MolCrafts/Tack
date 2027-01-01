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
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig, Molq, molqClient } from "@tack/compute";
import { agentOf, projectDir, sessionCwd } from "@tack/devkit";
import { openBacklog } from "./backlog/backlog.js";
import { local } from "./backlog/local.js";
import { type Checkout, checkoutOf, clash, type Place, placeOf } from "./checkout.js";
import { type HostSteps, SeriesEvents } from "./core/engine.js";
import { reportRuns } from "./footage.js";
import { ASK_GPUS, gpuBudget, withGpus } from "./gpus.js";
import { needRein, parseConfig, providers, type Workflows, type WorkflowsConfig } from "./host.js";
import { Followers, type Jobs, launch, renderResult, type WorkflowEngine } from "./launch.js";
import { isFatalMessage } from "./loop/errors.js";
import { finisher } from "./loop/finish.js";
import { repository } from "./loop/git.js";
import { hasJournal, Journal } from "./loop/journal.js";
import { runLoop } from "./loop/loop.js";
import { LOOP } from "./loop/meta.js";
import { type Args, readSettings } from "./loop/settings.js";
import { type ClusterStatus, reportsTraffic, type Traffic } from "./loop/throttle.js";
import { trunk } from "./loop/trunk.js";
import type { StopPolicy } from "./loop/types.js";
import { fileBoardStore, journalDirectory } from "./persist.js";
import { every, pulse } from "./pulse.js";
import { labRecorder } from "./record.js";
import { carryOn, type Resumer, resumeInterrupted } from "./resume.js";
import { createRoleStore, discoverSkills, rolesPath } from "./roles.js";
import { RunBoard, type WorkflowEvents } from "./runs.js";
import { mountSpurWeb, type SpurWebContext } from "./web.js";

export const name = "tack-spur";
export const inject = ["tools", "workflowEngine"];

declare const __SPUR_REVISION__: string | null;
const runtime = { revision: typeof __SPUR_REVISION__ === "string" ? __SPUR_REVISION__ : null, process: randomUUID(), started: performance.timeOrigin };

type Context = WorkflowEvents & SpurWebContext & {
  on(event: "tack/model-request", listener: (served: boolean) => void): unknown;
  tools: { register(definition: unknown): () => void };
  workflowEngine: WorkflowEngine;
  get(name: string): unknown;
  effect(execute: () => () => void, label?: string): void;
  logger: { warn(message: string): void; info(message: string): void };
};

export function apply(ctx: Context, row: Partial<WorkflowsConfig>): void {
  const config = parseConfig(row);
  const get = (service: string) => ctx.get(service);
  /** Tack's `tack run` command-line service (`@tack/plugins/headless-startup`) is there only in a headless run. */
  const headless = () => get("headlessStartup") !== undefined;
  const warn = (message: string): void => ctx.logger.warn(`tack-spur: ${message}`);
  const roles = createRoleStore(config.persist ? rolesPath() : undefined, warn);
  const events = new SeriesEvents(ctx, config.sandboxReaders, roles);
  // Runs started here are also recorded in the session's workspace (molab format); DSH's workspaces are read at each run.
  const workspaces = () => (get("workspaceRegistry") as { list(): { path: string }[] } | undefined)?.list().map(({ path }) => path) ?? [];
  const board = new RunBoard(config.persist ? fileBoardStore(undefined, warn) : undefined, labRecorder(workspaces, warn), warn);
  board.listen(events.taps);
  reportRuns(events.taps, (id) => board.get(id));
  ctx.effect(() => () => board.flush(), "tack-spur: keep the board");
  const followers = new Followers(events.taps, ctx.logger);
  const journals = config.persist ? journalDirectory() : undefined;

  // The model requests of each run whose provider counts them (`@tack/codex`). It does not say for which run: with
  // several, nobody is told, and the loop goes by its own calls.
  const counters = new Set<Traffic>();
  ctx.on("tack/model-request", (served) => {
    if (counters.size === 1) for (const counter of counters) counter[served ? "served" : "lost"] += 1;
  });
  /** What each live run of the loop holds, by its id. */
  const working = new Map<string, Place>();

  const workflows: Workflows = {
    board,
    run({ args, resume, stop, gpus: named, provider = config.provider, parent, toolCall, background = true, signal }) {
      const cwd = sessionCwd(get, parent);
      // The session may be in a subdirectory: the run is the project's.
      const checkout = checkoutOf(cwd);
      const place = placeOf(checkout, args);
      const other = [...working].find(([, one]) => clash(one, place));
      if (other !== undefined) {
        const [id, its] = other;
        const instead = its.root === checkout.root ? "" : `. A run in another worktree of the same repository needs a target_branch and a branch_prefix of its own (that one has ${its.target ?? "no branch"} and ${its.prefix})`;
        throw new Error(`run ${id} is already at work in ${its.root}: give it the work (tack spur add ${id} --args-file items.json), or end it and carry it on with new args (tack spur resume)${instead}`);
      }
      const asked = gpuBudget(args);
      // A run that is carried on was asked when it began.
      if (asked === "unasked" && resume === undefined) throw new Error(ASK_GPUS);
      if (resume !== undefined && (journals === undefined || !hasJournal(journals, resume))) throw new Error(`run ${resume} left no journal to carry on from; start a new run: its ledger says where the work stands`);
      if (args?.chief_change !== undefined) {
        needRein(get);
        if (journals === undefined || provider !== "codex" || headless()) throw new Error("chief_change needs tack web with persistent journals, codex and rein");
      }
      const known = providers(get);
      if (!known.includes(provider)) throw new Error(`subagent provider "${provider}" is not mounted here; available: ${known.join(", ")}`);
      const gpus = resume === undefined ? asked : named;
      const engine = events.engine(ctx.workflowEngine, async (steps) => {
        const journal = Journal.open(steps.runId, { dir: journals, from: resume, args, cwd: checkout.root, provider, sessionId: String(parent.session.id) });
        const counter: Traffic = { served: 0, lost: 0 };
        const counts = reportsTraffic(provider);
        if (counts) counters.add(counter);
        try {
          return await work(steps, { args, checkout, place, journal, stop, gpus, traffic: counts ? () => (counters.size === 1 ? { ...counter } : undefined) : undefined });
        } finally {
          counters.delete(counter);
          journal.close();
        }
      }, Infinity, config.stallTimeoutMs);
      const jobs = background ? (get("jobs") as Jobs | undefined) : undefined;
      const launched = launch({ engine, jobs, board, maxResultChars: config.maxResultChars }, followers, { meta: LOOP, args, subagentProvider: provider, parent, cwd, toolCall, signal });
      working.set(launched.runId, place);
      void launched.result.then(({ stopReason, error }) => {
        working.delete(launched.runId);
        if (config.resumeOnStart && launched.jobId !== undefined && stopReason === "error" && !isFatalMessage(error)) void again(launched.runId);
      });
      return { ...launched, provider };
    },
  };

  /** One run of the loop, from its arguments to its result. */
  async function work(steps: HostSteps, { args, checkout, place, journal, stop, gpus, traffic }: { args?: Args; checkout: Checkout; place: Place; journal: Journal; stop?: StopPolicy; gpus: number | "unasked" | "not needed" | undefined; traffic?: () => Traffic | undefined }): Promise<unknown> {
    const { root: cwd, common } = checkout;
    const machine = new Molq(loadConfig);
    if (typeof gpus === "number") await machine.setGpuBudget(gpus);
    const molq = await molqClient(loadConfig());
    const settings = readSettings(args, molq, checkout);
    const { clusters, agents, reportEvery, merge } = settings;
    const backlog = await openBacklog(args?.backlog, {
      // One run at a time has this checkout and prefix: it is the same one when it is carried on.
      owner: createHash("sha256").update([hostname(), checkout.key, place.prefix].join("\n")).digest("hex").slice(0, 8),
      // Ledger, evidence and worktrees go here too (loop/settings.ts, core/prompt.ts).
      dir: join(projectDir(cwd, "spur"), "backlog.git"),
      target: place.target ?? "",
      objects: join(common, "objects"),
      project: common,
      signal: steps.signal,
    });
    if (backlog !== local) steps.log(`backlog: ${backlog.name}`);
    /** What is on the clusters now, and how big they are; one that does not answer is not open. */
    const clusterLoad = async (): Promise<Record<string, ClusterStatus>> => {
      const sizes = await machine.capacities().catch(() => new Map<string, { cpus: number; gpus: number; memoryGib?: number }>());
      return Object.fromEntries(await Promise.all(clusters.map(async (cluster) => {
        const [running, queued, open] = await Promise.all([machine.jobs(cluster, "running"), machine.jobs(cluster, "queued"), true]).catch(() => [0, 0, false] as const);
        return [cluster, { running, queued, open, ...(open && sizes.get(cluster)) }] as const;
      })));
    };
    const remote = clusters.length > 0 ? clusterLoad : undefined;
    const measures = (jobs?: Parameters<typeof pulse>[3]) => pulse(board.get(steps.runId)!, agents, reportEvery || 60, jobs);
    const quiet = every(reportEvery, async () => {
      const load = Object.values((await remote?.()) ?? {});
      const sum = (key: "running" | "queued") => load.reduce((all, one) => all + one[key], 0);
      steps.log(measures(load.some(({ open }) => open) ? { running: sum("running"), queued: sum("queued") } : undefined));
    });
    try {
      return await runLoop(steps, {
        measures,
        runtime: args?.chief_change && runtime,
        settings,
        backlog,
        journal,
        stop,
        cwd,
        repository: repository(cwd),
        finisher: finisher(cwd, molq),
        trunk: merge && ((names) => trunk(cwd, merge, names, steps.signal)),
        traffic,
        clusterLoad: remote,
        maxCalls: config.maxTotalAgents,
        wait: (ms, signal) => sleep(ms, undefined, { signal }),
      });
    } finally {
      quiet();
    }
  }

  const resumer: Resumer = { board, workflows, agentOf: (sessionId) => agentOf<Agent>(get, sessionId), journals, logger: ctx.logger };
  const closing = new AbortController();
  ctx.effect(() => () => closing.abort(), "tack-spur: carry on interrupted runs");
  /** An error ended the run: whatever was wrong gets a minute to pass. Stopped before that, Tack does it on its next start. */
  const again = async (id: string): Promise<void> => {
    board.cutOff(id);
    if (await sleep(60_000, true, { signal: closing.signal }).catch(() => false)) await carryOn(resumer, id);
  };
  // Only `tack web` has sessions, and the web app comes up after the plugins that open them and run their agents.
  if (config.resumeOnStart) ctx.inject(["sessionController", "subagents", "webApp"], () => void resumeInterrupted(resumer));
  else for (const { id } of board.interrupted) board.notResumed(id, "resumeOnStart is off");

  const tool = defineTool({
    name: "spur_run",
    description:
      "Unattended development of a project towards a goal, for as long as there is something to do. A census finds what is needed and what depends on what; a lead takes the items on; one worker does each of them, from research where it is needed to the tests; a reviewer who wrote none of it checks it; and the lead merges it, or a PR is opened. With a reference implementation (oracle) results are held to it, and speed too, on every backend; compute goes through molq. Each agent runs on a Tack subagent (`provider`, default from config, normally codex). Under tack web it runs as a background job of this session: this returns the job id at once, the return value arrives with the completion notice; follow it with job_output, stop it with job_kill. Under tack run it waits and returns the value. The person follows phases and agents in the conversation and in the Spur panel. Pass spur's documented `args` (target, goal, oracle, compute, ...).",
    parameters: {
      args: { type: "object", additionalProperties: true, properties: {
        chief_change: {
          type: "object", additionalProperties: false,
          description: "Authorize the chief to edit Spur with tests, check, obtain Rein approval and advance an unoccupied local Tack branch. Never push.",
          properties: { checkout: { type: "string", required: true }, branch: { type: "string", required: true }, check: { type: "string", required: true } },
        },
      }, description: "spur's arguments, read by the loop as its `args` global (target, goal, oracle, build, test, compute, ...)." },
      agents: { type: "integer", description: "How many agents work at the same time. Set it when the user names a number or a scale, to that number (\"about a hundred agents\": 100). Leave it out when they say nothing: the default is 16." },
      gpu_budget: { type: "integer", description: "How many GPUs may be in use at the same time. Ask the person before you start a run, every time; never guess it. molq holds all GPU jobs of this machine to it." },
      provider: { type: "string", description: "Subagent provider for agent() calls that name none: codex, claude-code, spawn, ..." },
      background: { type: "boolean", description: "Run as a background job (default under tack web). A headless `tack run` waits for the run instead, since it exits when the turn ends." },
    },
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] },
    execute: async ({ args, agents, gpu_budget, provider, background }: { args?: Record<string, unknown>; agents?: number; gpu_budget?: number; provider?: string; background?: boolean }, exec: { signal: AbortSignal; agent: Agent; callId: unknown; rootCallId?: unknown }) => {
      const given = agents === undefined ? args : { ...args, agents };
      const { runId, jobId, result, provider: by } = workflows.run({
        // A headless run (`tack run`) ends with its turn and keeps only subagent children alive, never jobs: wait there.
        background: background ?? !headless(),
        signal: exec.signal,
        args: gpu_budget === undefined ? given : withGpus(given, gpu_budget),
        provider,
        parent: exec.agent,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
      });
      if (jobId === undefined) return { text: renderResult(LOOP.name, await result, config.maxResultChars), runId };
      return { text: `spur started in the background as job ${jobId} on provider ${by}. Its return value arrives with the completion notice; check on it with job_output, stop it with job_kill.`, runId, jobId };
    },
  } as never);
  ctx.effect(() => ctx.tools.register(tool), "tack-spur: tools");
  mountSpurWeb(ctx, { workflows, provider: config.provider, journals, get, roles, skills: () => discoverSkills() });
}
