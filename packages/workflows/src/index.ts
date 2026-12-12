/**
 * `tack-workflows`: saved workflows on DeepSeek Harness's own workflow engine.
 *
 * DSH ships the engine (`dsh-workflow-ptc`: `agent`, `parallel`, `pipeline`,
 * `phase`, `log`, the Claude Code dynamic-workflow vocabulary) and the
 * model-facing `workflow` tool that runs a script the model writes. This
 * plugin adds what a team keeps between sessions: workflow files found by
 * name (`.tack/workflows`, `.claude/workflows`, and the loops shipped here),
 * run on Tack's subagents (Codex by default) as owned background jobs, and a
 * Workflows panel in Tack's browser UI that lists the catalog and follows
 * every live run, including the ones the model writes itself.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { findWorkflow, listWorkflows } from "./catalog.js";
import { describeWorkflow, parseConfig, providers, sessionCwd, type Workflows } from "./host.js";
import { Followers, type Jobs, launch, type LaunchDeps, renderResult, type Taps, type WorkflowEngine } from "./launch.js";
import { RunBoard, type WorkflowEvents } from "./runs.js";
import { labRecorder } from "./record.js";
import { mountWorkflowsWeb, type WorkflowsWebContext } from "./web.js";

export const name = "tack-workflows";
export const inject = ["tools", "workflowEngine"];

/** Tack's `tack run` command-line service (`@tack/plugins/headless-startup`), present only in a headless run. */
const HEADLESS_SERVICE = "headlessStartup";

export { parseWorkflowSource, listWorkflows, findWorkflow, BUNDLED_DIR } from "./catalog.js";
export { compatScript, PRELUDE } from "./compat.js";
export { RunBoard } from "./runs.js";
export { describeWorkflow, parseConfig, providers, sessionCwd, type Workflows, type WorkflowsConfig } from "./host.js";

type Context = WorkflowEvents & Taps & Partial<WorkflowsWebContext> & {
  tools: { register(definition: unknown): () => void };
  workflowEngine: WorkflowEngine;
  get(name: string): unknown;
  effect(execute: () => () => void, label?: string): void;
  logger: { warn(message: string): void };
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
  // Runs started here are also recorded in the session's workspace (molab format); DSH's workspaces are read at each run.
  const workspaceDirs = (): string[] => {
    try {
      return (ctx.get("workspaceRegistry") as { list(): { path: string }[] } | undefined)?.list().map((workspace) => workspace.path) ?? [];
    } catch {
      return [];
    }
  };
  const board = new RunBoard(undefined, labRecorder(workspaceDirs));
  board.listen(ctx);
  const followers = new Followers(ctx, ctx.logger);
  const deps: LaunchDeps = { engine: ctx.workflowEngine, jobs: () => ctx.get("jobs") as Jobs | undefined, board, logger: ctx.logger, maxResultChars: config.maxResultChars };

  const workflows: Workflows = {
    board,
    run(request) {
      const cwd = sessionCwd((service) => ctx.get(service), request.parent);
      const workflow = findWorkflow(cwd, request.name);
      const provider = request.provider?.trim() || config.provider;
      const known = providers((service) => ctx.get(service));
      if (known.length > 0 && !known.includes(provider)) throw new Error(`subagent provider "${provider}" is not mounted here; available: ${known.join(", ")}`);
      const launched = launch(deps, followers, {
        workflow,
        ...(request.args !== undefined && { args: request.args }),
        provider,
        ...(config.maxTotalAgents !== undefined && { maxTotalAgents: config.maxTotalAgents }),
        parent: request.parent,
        cwd,
        ...(request.toolCall !== undefined && { toolCall: request.toolCall }),
        ...(request.background !== undefined && { background: request.background }),
        ...(request.signal !== undefined && { signal: request.signal }),
      });
      return { ...launched, provider, workflow };
    },
  };

  const list = defineTool({
    name: "workflow_list",
    description:
      "List the saved workflows this session can run by name with workflow_run: Claude-format files in .tack/workflows and .claude/workflows of the working directory, and the loops Tack ships (autodev: find capability, backend and speed gaps against a reference, understand and optimize its algorithm, implement it on CPU, CUDA and other backends with GPU runs on the molq cluster, compare every backend with the oracle and CPU, optimize, merge or open a PR for the superagent, clean up). Grok .rhai loops are listed but must be translated to JavaScript first.",
    parameters: {},
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] },
    execute: async (_args: never, exec: ToolExec) => {
      const cwd = exec.agent === undefined ? process.cwd() : sessionCwd((service) => ctx.get(service), exec.agent);
      return { cwd, defaultProvider: config.provider, providers: providers((service) => ctx.get(service)), workflows: listWorkflows(cwd).map(describeWorkflow) } as never;
    },
  } as never);

  const run = defineTool({
    name: "workflow_run",
    description:
      "Run a saved workflow by name (see workflow_list) on DSH's workflow engine. Each agent() in it runs on a Tack subagent: `provider` (default from config, normally codex) unless the script names one. Under tack web it runs as a background job: this returns the job id at once, the return value arrives with the completion notice; follow it with job_output, stop it with job_kill. Under tack run it waits for the run and returns the value. The person sees phases and agents in the conversation and in the Workflows panel. Use when the user asks for a named workflow or a long autonomous loop; pass the workflow's documented `args`.",
    parameters: {
      name: { type: "string", required: true, description: "The workflow's meta.name." },
      args: { type: "object", additionalProperties: true, description: "Arguments the workflow reads as its `args` global (an object)." },
      provider: { type: "string", description: "Subagent provider for agent() calls that name none: codex, claude-code, spawn, ..." },
      background: { type: "boolean", description: "Run as a background job (default under tack web). A headless `tack run` waits for the run instead, since it exits when the turn ends." },
    },
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] },
    execute: async (args: { name: string; args?: Record<string, unknown>; provider?: string; background?: boolean }, exec: ToolExec) => {
      if (exec.agent === undefined) throw new Error("workflow_run needs a calling agent");
      // A headless run (`tack run`) ends with its turn and keeps only subagent children alive, never jobs: wait there.
      const background = args.background ?? ctx.get(HEADLESS_SERVICE) === undefined;
      const started = workflows.run({
        background,
        signal: exec.signal,
        name: args.name,
        ...(args.args !== undefined && { args: args.args }),
        ...(args.provider !== undefined && { provider: args.provider }),
        parent: exec.agent,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
      });
      if (started.jobId === undefined) {
        const result = await started.result;
        return { text: renderResult(started.workflow.name, result, config.maxResultChars), runId: started.runId } as never;
      }
      return {
        text: `workflow "${started.workflow.name}" (${started.workflow.path}) started in the background as job ${started.jobId} on provider ${started.provider}. Its return value arrives with the completion notice; check on it with job_output, stop it with job_kill.`,
        runId: started.runId,
        jobId: started.jobId,
      } as never;
    },
  } as never);

  const disposers = [ctx.tools.register(list), ctx.tools.register(run)];
  ctx.effect(() => () => {
    for (const dispose of disposers) dispose();
  }, "tack-workflows: tools");
  if (ctx.inject !== undefined) mountWorkflowsWeb(ctx as Context & WorkflowsWebContext, { workflows, config, get: (service) => ctx.get(service) });
}
