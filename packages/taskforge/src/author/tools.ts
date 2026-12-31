/**
 * The plugin's operational tools beside the flow's stage tools (flow/tools.ts):
 * computations and images (taskforge_compute, taskforge_image), decisions only the user or the
 * operator can make (taskforge_decide), the blind-solving execution service (taskforge_solve)
 * and ATIF export (taskforge_atif), on a task Stage01 started. Each returns plain
 * JSON; the harness bridge shows it to the model.
 */
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { ToolCallContext, ToolDefinition } from "@tack/harness";
import type { TaskforgeConfig } from "../shared/config.js";
import { openJobs } from "../shared/jobs.js";
import { buildImage, planImage, resolveImage } from "../shared/molq.js";
import { appendJsonl, inside, readJson, readJsonl, requireTask, sha256File, writeJson } from "../shared/task.js";
import { computeStatus, submitCompute, taskJobs, type ComputeRequest } from "./compute.js";
import { exportTaskAtif, regrade } from "../grade/index.js";
import { roundDirs, roundPackage, roundResult, startRounds, type Headless } from "../solve/index.js";
import { advanceValidation } from "../solve/pipeline.js";
import { serviceReady, serviceSession } from "../solve/service.js";
import { evaluationPath } from "../flow/validation.js";

type Args = Record<string, unknown>;

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[], execute: (args: Args, context: ToolCallContext) => unknown): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },
    execute: (args: never, context: ToolCallContext) => execute(args as Args, context),
  };
}

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const taskArg = str("The task directory (absolute, or relative to the working directory).");

function taskOf(args: Args): string {
  if (typeof args.task_dir !== "string" || args.task_dir.trim() === "") throw new Error("task_dir is required");
  const task = resolve(args.task_dir);
  requireTask(task);
  return task;
}

/** Decision requests (taskforge_decide) without an answer, oldest first. */
export function openDecisions(task: string): Record<string, unknown>[] {
  const events = readJsonl<Record<string, unknown>>(join(task, "decisions.jsonl"));
  return events.filter((event) => event.type === "request" && !events.some((answer) => answer.type === "answer" && answer.id === event.id));
}

/** How far a task's final delivery got: Stage08 records `final_publication` or `final_freeze` in the input manifest. */
export function finalDelivery(task: string): { signal: "published" | "frozen"; record: Record<string, unknown> } | undefined {
  const manifest = readJson<Record<string, unknown>>(join(task, "inputs", "input-manifest.json"));
  const record = (manifest?.final_publication ?? manifest?.final_freeze) as Record<string, unknown> | undefined;
  if (record === undefined) return undefined;
  return { signal: manifest?.final_publication !== undefined ? "published" : "frozen", record };
}

/** A task at a glance: identity, Stage01 readiness, the current package and its rounds, delivery, jobs and open decisions. */
export function taskStatus(config: TaskforgeConfig, task: string): Record<string, unknown> {
  requireTask(task);
  const question = readJson<Record<string, unknown>>(join(task, "inputs", "question-config.json"));
  const manifest = readJson<Record<string, unknown>>(join(task, "inputs", "input-manifest.json"));
  let current: Record<string, unknown>;
  try {
    const pkg = roundPackage(task);
    const rounds = (["oracle", "blind"] as const).flatMap((mode) => roundDirs(task, pkg.frozen.version, mode).map((dir) => {
      const result = roundResult(dir);
      return { mode, round: result?.round, status: result?.status ?? "unknown", reward: result?.reward ?? null, termination: result?.termination ?? null };
    }));
    current = { plan: pkg.protocol.plan, evaluation: readJson(evaluationPath(join(task, pkg.revision))), revision: pkg.revision, digest: pkg.frozen.digest, max_blind_rounds: pkg.rounds, analysis_threshold: pkg.threshold, rounds };
  } catch (error) {
    current = { none: error instanceof Error ? error.message : String(error) };
  }
  const delivery = finalDelivery(task);
  return {
    task_id: question?.task_id ?? null,
    question_id: question?.question_id ?? null,
    mode: (question?.execution as Record<string, unknown> | undefined)?.mode ?? null,
    stage01: manifest?.status === "ready" ? "ready" : "prepared",
    current_package: current,
    delivery: delivery === undefined ? null : { signal: delivery.signal, ...delivery.record },
    jobs_in_progress: openJobs(config, task).map((job) => ({ run_id: job.runId, kind: job.kind, name: job.name, state: job.facts?.state ?? "submitted" })),
    open_decisions: openDecisions(task),
  };
}

export function authorTools(config: TaskforgeConfig): ToolDefinition[] {
  return [
    tool(
      "taskforge_compute",
      "Run a computation on the compute cluster (never on the host). `submit`: workdir (a directory inside the task) is copied into the job's run directory and `command` runs there (e.g. \"bash run.sh\"); inputs (paths inside the task) appear read-only at $Q_INPUTS/<n>-<name>; results come back to <task>/.molq/jobs/<run_id>/ and to results_dir when given; the machine's network proxy is already in the environment; shards=N submits N parallel jobs (each sees Q_SHARD_INDEX, Q_SHARD_COUNT; results in results_dir/shard-NN) with one notice when all end. After submitting, end your turn — a message arrives when it ends. `status` / `logs` / `cancel` take run_id; `list` lists the task's jobs.",
      {
        task_dir: taskArg,
        action: { type: "string", enum: ["submit", "status", "logs", "cancel", "list"] },
        workdir: str("submit: directory inside the task holding the scripts and inputs."),
        command: str("submit: shell command run in the copied workdir."),
        inputs: { type: "array", items: { type: "string" } },
        cpus: int("submit: CPUs (default 8)."),
        memory_gib: int("submit: memory in GiB (default 16)."),
        time_limit_seconds: int("submit: wall clock of the command (default 7200, max 86400)."),
        image: str("submit: repo@sha256 image (default: the configured base image)."),
        name: str("submit: job name."),
        results_dir: str("submit: directory inside the task to copy the results to."),
        shards: int("submit: parallel jobs (1–32)."),
        run_id: str("status/logs/cancel: the job."),
        stream: { type: "string", enum: ["stdout", "stderr"] },
      },
      ["task_dir", "action"],
      async (args, context) => {
        const task = taskOf(args);
        if (args.action === "submit") return submitCompute(config, { ...(args as unknown as ComputeRequest), task_dir: task }, context.sessionId);
        if (args.action === "list") return { jobs: taskJobs(config, task) };
        if (typeof args.run_id !== "string") throw new Error("run_id is required");
        return computeStatus(config, args.run_id, args.action as "status" | "logs" | "cancel", (args.stream as "stdout" | "stderr" | undefined) ?? "stdout");
      },
    ),
    tool(
      "taskforge_image",
      "Images for computations and task packages, made the way the compute cluster says. `build`: context is a directory inside the task with a Dockerfile whose external FROM lines are digest-pinned and that does not COPY/ADD local files (install software online; ship data with the package instead); family is a short name ([a-z0-9-]). Returns repo:tag@sha256:... (may take many minutes). `plan`: what a build would do. `resolve`: a tagged reference to its current digest (private projects are read with the user's own account)." + imageBuildNote(config),
      { task_dir: taskArg, action: { type: "string", enum: ["build", "plan", "resolve"] }, context: str("build/plan: build-context directory inside the task."), family: str("build/plan: image family."), reference: str("resolve: repo:tag.") },
      ["task_dir", "action"],
      async (args) => {
        const task = taskOf(args);
        if (args.action === "resolve") {
          if (typeof args.reference !== "string") throw new Error("reference is required");
          const reply = await resolveImage(config, args.reference);
          if (!reply.ok) throw new Error(`resolve failed: ${JSON.stringify(reply.error).slice(0, 1500)}`);
          return reply.result;
        }
        const context = resolve(task, String(args.context ?? ""));
        if (!inside(task, context) || !existsSync(join(context, "Dockerfile"))) throw new Error("context must be a directory inside the task with a Dockerfile");
        if (typeof args.family !== "string" || !/^[a-z0-9][a-z0-9-]{0,48}$/.test(args.family)) throw new Error("family must match [a-z0-9][a-z0-9-]{0,48}");
        const dockerfile = join(context, "Dockerfile");
        const digest = sha256File(dockerfile);
        const profile = { context, family: args.family };
        const reply = args.action === "plan" ? await planImage(config, profile) : await buildImage(config, profile);
        if (!reply.ok) throw new Error(`${String(args.action)} failed: ${JSON.stringify(reply.error).slice(0, 2000)}`);
        if (args.action === "build") {
          if (sha256File(dockerfile) !== digest) throw new Error("Dockerfile changed during build");
          writeJson(join(task, "work", "images", `${args.family}.json`), reply.result);
          writeJson(join(task, "work", "images", "builds", `${digest}.json`), reply.result);
        }
        return reply.result;
      },
    ),
    tool(
      "taskforge_decide",
      "Ask the user for a decision only they can make (missing or conflicting inputs, an undecided question type with real disagreement, a goal the materials cannot support, a limit that forces changing their requirements, reconstruct-or-accept). Give the options with what each would change in the question, your recommendation and its evidence. Then end your turn: the answer arrives as the next user message.",
      {
        task_dir: taskArg,
        question: str("The decision needed, in one or two sentences."),
        options: { type: "array", items: { type: "object", properties: { id: { type: "string" }, label: { type: "string" }, consequence: { type: "string" } }, required: ["id", "label", "consequence"], additionalProperties: false } },
        recommendation: str("The id of the recommended option."),
        reason: str("The evidence for the recommendation."),
        kind: { type: "string", enum: ["choice", "operator_action"], description: "choice (default): a decision you can carry out once answered. operator_action: something only the operator or the runtime can do first (a platform fault, a missing credential or quota); it is never answered automatically — wait for the operator's notice." },
      },
      ["task_dir", "question", "options", "recommendation", "reason"],
      (args, context) => {
        const task = taskOf(args);
        const options = args.options as { id: string; label: string }[];
        if (!options.some((option) => option.id === args.recommendation)) throw new Error("recommendation must be one of the option ids");
        const id = `d${readJsonl(join(task, "decisions.jsonl")).filter((item) => (item as { type?: string }).type === "request").length + 1}`;
        appendJsonl(join(task, "decisions.jsonl"), { type: "request", id, at: new Date().toISOString(), session: context.sessionId, kind: args.kind === "operator_action" ? "operator_action" : "choice", question: args.question, options: args.options, recommendation: args.recommendation, reason: args.reason });
        return { decision_id: id, next: "End your turn now. The user's answer arrives as the next message." };
      },
    ),
  ];
}

export function solveTools(config: TaskforgeConfig, headless: Headless): ToolDefinition[] {
  return [
    tool(
      "taskforge_solve",
      "Stage04 execution service. ready writes a receipt; bind it using taskforge_blind service-ready. run without overrides starts or resumes the configured plan, including controls and fresh Tack solvers, each with a separate verifier. Calibration stops on the first score above threshold. Evaluation fills every model/attempt. End your turn after starting. Tack records the evidence and sends a terminal notice. status lists rounds. On a plan use regrade with repair to rescore sealed submissions. Optionally supply scales on the initial run. Manual count, oracle, and model overrides are legacy only.",
      {
        task_dir: taskArg,
        action: { type: "string", enum: ["ready", "run", "status", "regrade"] },
        version: int("The package version (default: the current one)."),
        mode: { type: "string", enum: ["blind", "oracle"] },
        count: int("run: rounds to start now."),
        round: int("legacy regrade: the round number."),
        repair: { type: "object", additionalProperties: false, required: ["tests","reviewer","reason","evidence_id"],
          properties: { tests: str("New tests directory"), reviewer: str("Reviewer"), reason: str("Defect"), evidence_id: str("Current evaluation digest") } },
        scales: { type: "array", items: { type: "object", additionalProperties: false, required: ["scale","inputs"],
          properties: { scale: int("Increasing input scale"), inputs: str("Directory, first matches environment/inputs") } } },
        harness: str("run: solver harness override (default from configuration)."),
        model: str("run: solver model override (default from configuration)."),
      },
      ["task_dir", "action"],
      async (args, context) => {
        const task = taskOf(args);
        const harness = typeof args.harness === "string" ? args.harness : config.solver.harness;
        const model = typeof args.model === "string" ? args.model : config.solver.model;
        if (args.action === "ready") {
          return serviceReady(config, task, { harness, model });
        }
        const pkg = roundPackage(task, typeof args.version === "number" ? args.version : undefined);
        const version = pkg.frozen.version;
        const mode = (args.mode as "blind" | "oracle" | undefined) ?? "blind";
        if (args.action === "status") {
          const path = evaluationPath(join(task, pkg.revision));
          return { version, evaluation: readJson(path), evidence_id: existsSync(path) ? sha256File(path) : undefined, rounds: (["oracle", "blind"] as const).flatMap((item) => roundDirs(task, version, item).map((dir) => ({ dir: relative(task, dir), ...roundResult(dir) }))) };
        }
        if (pkg.protocol.plan) {
          if ((args.action !== "run" && args.action !== "regrade") || args.round !== undefined || args.count !== undefined || args.harness !== undefined || args.model !== undefined || mode !== "blind") throw new Error("run the bound plan without overrides");
          if ((args.action === "regrade") !== (args.repair !== undefined) || (args.action === "regrade" && args.scales !== undefined)) throw new Error("planned regrade requires repair only");
          return advanceValidation(config, task, version, headless, context.sessionId, undefined, { repair: args.repair, scales: args.scales });
        }
        if (args.action === "regrade") {
          if (typeof args.round !== "number") throw new Error("round is required");
          return regrade(config, task, version, mode, args.round, context.sessionId);
        }
        if (mode === "blind" && serviceSession(task, version, pkg.frozen.digest) === undefined) {
          throw new Error("ready the service for this package first (taskforge_solve action=ready, then taskforge_blind action=service-ready)");
        }
        return startRounds(config, { task, version, mode, ...(typeof args.count === "number" && { count: args.count }), ...(typeof args.harness === "string" && { harness: args.harness }), ...(typeof args.model === "string" && { model: args.model }), sessionId: context.sessionId }, headless);
      },
    ),
  ];
}

/** What a Dockerfile must do itself to reach the network during a build (from the config). */
export function imageBuildNote(config: TaskforgeConfig): string {
  const env = Object.entries(config.imageBuild.env);
  const parts = [
    " Build network: build steps get no environment from the host.",
    env.length > 0 ? ` A Dockerfile that downloads anything sets, right after FROM: ENV ${env.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(" ")}.` : "",
    config.imageBuild.packageIndex !== undefined ? ` Python packages come from the package index ${config.imageBuild.packageIndex} (pip install --index-url ${config.imageBuild.packageIndex} --trusted-host ${new URL(config.imageBuild.packageIndex).host} ...); compute jobs can use the same index.` : "",
  ];
  return parts.join("");
}

export function gradeTools(config: TaskforgeConfig): ToolDefinition[] {
  return [
    tool(
      "taskforge_atif",
      "Export every trajectory of the task (controller sessions and blind rounds) to ATIF with Harbor's own converters, and validate each with Harbor's validator. Writes atif/summary.json and groups scored trajectories by version, model and attempt.",
      { task_dir: taskArg },
      ["task_dir"],
      (args) => exportTaskAtif(config, taskOf(args)),
    ),
  ];
}
