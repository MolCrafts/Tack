/**
 * Molab structure and compute, through the served scope. Molab decides run
 * identity, resume semantics and dispatch; these tools only call its verbs.
 * Starting an attempt dry-runs the experiment's workflow first, so a workflow
 * molab cannot compile never reaches compute; there is no human approval step.
 */
import { checkBudget } from "./budget.js";
import { MolabError } from "../molab/client.js";
import { assetIdOf, executionRef, runRef } from "../molab/refs.js";
import type { DryRun, KnowledgeList } from "../molab/schemas.js";
import { clipJson, type ResearchDeps, type ToolSpec } from "./types.js";

const RUN_PARAMS = {
  project: { type: "string", required: true, description: "Project id ('-' when molab serves that project or below)." },
  experiment: { type: "string", required: true, description: "Experiment id." },
  run: { type: "string", required: true, description: "Run id." },
} as const;

const DEFAULT_PROJECT = "-";

/** The dry run of an experiment's workflow, with molab's two expected refusals said plainly. */
async function dryRunOf(deps: ResearchDeps, project: string, experiment: string, source: "code" | "stored", signal: AbortSignal): Promise<DryRun> {
  try {
    return await deps.molab.dryRun(project, experiment, signal, source);
  } catch (error) {
    if (error instanceof MolabError && error.status === 404) {
      throw new Error(`no workflow is stored for experiment ${experiment} yet (${error.detail}): have a worker write it first`, { cause: error });
    }
    if (error instanceof MolabError && error.status === 400) {
      throw new Error(`the workflow of experiment ${experiment} does not compile: ${error.detail}. Send it back to the worker.`, { cause: error });
    }
    throw error;
  }
}

/** What a dry run would execute: waves, branches and run parameters, as a person reads it. */
export function describeDryRun(dry: DryRun): string {
  const waves = dry.waves.map((wave, index) => `- wave ${index + 1}: ${wave.join(", ")}`);
  const branches = dry.branches.map((branch) => `- ${branch.source} → ${branch.target}${branch.label ? ` (${branch.label})` : ""}`);
  return [
    `Workflow ${dry.workflow.name} of experiment ${dry.experiment.name} (${dry.experiment.id}, ${dry.experiment.path}): ${dry.waves.length} wave(s), ${dry.runs.length} run(s), ${dry.branches.length} branch(es).`,
    `Source: ${dry.source}${dry.entrypoint ? ` (${dry.entrypoint})` : ""}.`,
    ["Waves:", ...(waves.length > 0 ? waves : ["- (none)"])].join("\n"),
    ...(branches.length > 0 ? [["Branches:", ...branches].join("\n")] : []),
    `Runs:\n${clipJson(dry.runs.map((run) => run.params), 3_000)}`,
  ].join("\n\n");
}

export function molabDryRun(deps: ResearchDeps): ToolSpec<{ experiment: string; project?: string; source?: "code" | "stored" }> {
  return {
    name: "molab_dry_run",
    description: [
      "Preview an experiment's workflow without creating records or executing anything.",
      "source code (default) imports the current script in an isolated scratch process and shows its declared runs; source stored walks the saved graph and registered run inventory, which may include historical runs.",
      "404 when no workflow is stored yet; 400 when it does not compile.",
    ].join(" "),
    parameters: {
      experiment: { type: "string", required: true, description: "Experiment id." },
      project: { type: "string", description: "Project id ('-' when molab serves that project or below; the default)." },
      source: { type: "string", enum: ["code", "stored"], description: "code (default): current source declaration; stored: saved graph and registered inventory." },
    },
    async execute(args, exec) {
      const dry = await dryRunOf(deps, args.project ?? DEFAULT_PROJECT, args.experiment, args.source ?? "code", exec.signal);
      return { text: `Dry run (nothing was executed).\n\n${describeDryRun(dry)}`, meta: dry };
    },
  };
}

interface CreateExperimentArgs {
  project: string;
  name: string;
  description?: string;
  parameterSpace?: Record<string, unknown>;
  workflowSource?: Record<string, unknown>;
  defaultTarget?: string;
}

export function molabCreateExperiment(deps: ResearchDeps): ToolSpec<CreateExperimentArgs> {
  return {
    name: "molab_create_experiment",
    description:
      "Create an experiment: a new testable question or comparison design. Changing the hypothesis, main method or comparison design is a new experiment; varying declared parameters or seeds is a new run in the existing one.",
    parameters: {
      project: { type: "string", required: true, description: "Project id." },
      name: { type: "string", required: true },
      description: { type: "string" },
      parameterSpace: { type: "json", description: "Parameter space definition." },
      workflowSource: { type: "json", description: "Workflow IR document, bound as the document kind." },
      defaultTarget: { type: "string", description: "Compute target new runs default to." },
    },
    async execute(args) {
      const { project, ...body } = args;
      const experiment = await deps.molab.createExperiment(project, body);
      return { text: `Created experiment ${experiment.name} (${experiment.id}), ref ${experiment.ref}.`, meta: experiment };
    },
  };
}

export function molabCreateRun(deps: ResearchDeps): ToolSpec<{ project: string; experiment: string; params: Record<string, unknown>; inputs?: string[]; target?: string }> {
  return {
    name: "molab_create_run",
    description:
      "Create a run in an experiment: one set of declared parameters (including the seed) and the registered assets it consumes. A retry of a failed attempt is not a new run; start a new attempt with molab_start_execution instead.",
    parameters: {
      project: { type: "string", required: true },
      experiment: { type: "string", required: true },
      params: { type: "json", required: true, description: "Run parameters." },
      inputs: {
        type: "array",
        items: { type: "string" },
        description: "molab:asset/<id> refs of registered assets this run consumes (another run's products); molab binds them into the root task as paths.",
      },
      target: { type: "string", description: "Compute target hint." },
    },
    async execute(args) {
      const inputs = (args.inputs ?? []).map(assetIdOf);
      const run = await deps.molab.createRun(args.project, args.experiment, {
        params: args.params,
        ...(inputs.length > 0 && { inputs }),
        ...(args.target !== undefined && { target: args.target }),
      });
      // Refs name entities by id: the experiment argument may be a name, molab's answer carries the id.
      return { text: `Created run ${run.name} (${run.id}), ref ${runRef(run.experimentId, run.id)}.`, meta: run };
    },
  };
}

interface StartArgs {
  budgetPath?: string;
  requestKey?: string;
  project: string;
  experiment: string;
  run: string;
  mode?: "initial" | "rerun" | "resume" | "reproduce";
  basedOnExecutionId?: string;
  target?: string;
}

export function molabStartExecution(deps: ResearchDeps): ToolSpec<StartArgs> {
  return {
    name: "molab_start_execution",
    description: [
      "Start one attempt of a run through molab: to this machine by default (target local), or to a registered compute target via molq.",
      "mode: initial for a new run; resume continues a failed attempt from its completed nodes; rerun recomputes; reproduce checks a succeeded one.",
      "The experiment's workflow is dry-run first; an attempt starts at once when the dry run succeeds (no approval step).",
      "In Research always supply budgetPath, requestKey and explicit target. Reserve before submitting. Molab uses target defaults, verify resource limits separately.",
      "Compute takes time: after it starts, schedule a check rather than polling.",
    ].join(" "),
    parameters: {
      ...RUN_PARAMS,
      budgetPath: { type: "string", description: "Path of the confirmed budget Decision. See molab_write_knowledge for the JSON format." },
      requestKey: { type: "string", description: "Unique reservation key. Reuse only for a lost response on this same run. New attempts need fresh reservations." },
      mode: { type: "string", enum: ["initial", "rerun", "resume", "reproduce"] },
      basedOnExecutionId: { type: "string", description: "Predecessor attempt for resume / rerun / reproduce." },
      target: { type: "string", description: "Compute target name (default: local, this machine)." },
    },
    async execute(args, exec) {
      // Other methods mounted over the research bundle have their own compute policies.
      const required = deps.config.requireResearchBudget && (exec.preset === undefined || exec.preset === "research");
      if (required || args.budgetPath !== undefined || args.requestKey !== undefined) {
        if (!args.budgetPath || !args.requestKey) throw new Error("Supply both budgetPath and requestKey.");
        const decision = await deps.molab.readDoc(args.budgetPath, exec.signal);
        checkBudget(decision, args, args.target, args.requestKey);
        const { targets } = await deps.molab.targets(exec.signal);
        if (!targets.some((target) => target.name === args.target)) throw new Error("Budget target is not registered.");
      }
      // A workflow molab cannot compile fails here, before anything is submitted.
      const dry = await dryRunOf(deps, args.project, args.experiment, "code", exec.signal);
      const at = { project: args.project, experiment: args.experiment, run: args.run };
      const execution = await deps.molab.createExecution(
        at,
        {
          ...(args.mode !== undefined && { mode: args.mode }),
          ...(args.basedOnExecutionId !== undefined && { basedOnExecutionId: args.basedOnExecutionId }),
          ...(args.target !== undefined && { target: args.target }),
          ...(args.requestKey !== undefined && { requestKey: args.requestKey }),
          requestedBy: deps.config.createdBy,
        },
        exec.signal,
      );
      const ref = executionRef(dry.experiment.id, args.run, execution.id);
      return { text: `Attempt ${execution.id} (${execution.status}), ref ${ref}.`, meta: execution };
    },
  };
}

export function molabCancelExecution(deps: ResearchDeps): ToolSpec<{ project: string; experiment: string; run: string; execution: string }> {
  return {
    name: "molab_cancel_execution",
    description: "Cancel one attempt of a run (its molq job too).",
    parameters: { ...RUN_PARAMS, execution: { type: "string", required: true, description: "Attempt id, e.g. e01." } },
    async execute(args) {
      const at = { project: args.project, experiment: args.experiment, run: args.run };
      const result = await deps.molab.cancelExecution(at, args.execution);
      const run = await deps.molab.getRun(at);
      return { text: `Cancel requested for ${executionRef(run.experimentId, run.id, args.execution)}.`, meta: result };
    },
  };
}
