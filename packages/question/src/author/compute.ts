/**
 * `q_compute`: the author's computations as molq jobs on the configured
 * cluster — never on the host. The work directory is copied into the job's run
 * directory, where the command runs; everything the command writes there comes
 * back when the job ends, and a notice is sent to the session.
 */
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { QuestionConfig } from "../shared/config.js";
import { allJobs, loadJob, runDirectory, submit, type JobRecord } from "../shared/jobs.js";
import { jobCancel, jobLogs, jobStatus, jobFacts } from "../shared/molq.js";
import { IMAGE_PATTERN, inside, requireTask } from "../shared/task.js";

export const WORK_TARGET = "/q-work";
export const INPUTS_TARGET = "/q-inputs";

export interface ComputeRequest {
  task_dir: string;
  workdir: string;
  command: string;
  inputs?: string[];
  cpus?: number;
  memory_gib?: number;
  time_limit_seconds?: number;
  image?: string;
  name?: string;
  results_dir?: string;
  shards?: number;
}

export const AFTER_SUBMIT =
  "The job runs on the compute cluster. End your turn unless you have other work that does not need its results: " +
  "this session receives a message when the job (or every shard) has ended, with its state and where the results are. " +
  "Do not poll q_compute to wait. The command is stopped about 15 minutes before time_limit_seconds so that what it wrote is still returned: write results as you go.";

function integer(value: unknown, fallback: number, min: number, max: number, label: string): number {
  const number = value ?? fallback;
  if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
  return number;
}

export function computeSpec(config: QuestionConfig, request: ComputeRequest, shard?: { index: number; count: number }): { spec: Record<string, unknown>; task: string; resultsDir?: string; name: string } {
  const task = resolve(request.task_dir);
  requireTask(task);
  const workdir = resolve(task, request.workdir);
  if (!inside(task, workdir)) throw new Error(`workdir ${workdir} is outside the task ${task}`);
  if (inside(join(task, ".molq"), workdir) || inside(join(task, "package"), workdir) || inside(join(task, "artifacts"), workdir)) throw new Error("workdir cannot be a job directory or a package");
  if (!existsSync(workdir) || !statSync(workdir).isDirectory()) throw new Error(`workdir ${workdir} is not a directory`);
  if (typeof request.command !== "string" || request.command.trim() === "") throw new Error('command is required, e.g. "bash run.sh"');
  const cpus = integer(request.cpus, 8, 1, 512, "cpus");
  const memory = integer(request.memory_gib, 16, 1, 1024, "memory_gib");
  const limit = integer(request.time_limit_seconds, 7200, 1201, 86400, "time_limit_seconds (includes about 20 minutes of staging; more than 1200)");
  const image = request.image ?? config.defaultImage;
  if (!IMAGE_PATTERN.test(image)) throw new Error(`image must be a digest reference repo@sha256:<64 hex> (see q_image), got ${image || "(none configured)"}`);
  const mounts = [{ source: workdir, target: WORK_TARGET, read_only: true }];
  for (const [index, input] of (request.inputs ?? []).entries()) {
    const source = resolve(task, input);
    if (!inside(task, source)) throw new Error(`input ${source} is outside the task`);
    if (!existsSync(source)) throw new Error(`input ${source} does not exist`);
    mounts.push({ source, target: `${INPUTS_TARGET}/${index + 1}-${basename(source)}`, read_only: true });
  }
  if (mounts.length > 16) throw new Error("at most 15 inputs besides the work directory");
  const resultsDir = request.results_dir === undefined ? undefined : resolve(task, request.results_dir);
  if (resultsDir !== undefined && !inside(task, resultsDir)) throw new Error(`results_dir ${resultsDir} is outside the task`);
  const base = (request.name ?? `q-${basename(workdir)}`).replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 100) || "q-compute";
  const name = shard === undefined ? base : `${base}-s${String(shard.index).padStart(2, "0")}`;
  const env: Record<string, string> = {
    ...config.jobEnv,
    Q_INPUTS: INPUTS_TARGET,
    ...(shard !== undefined && { Q_SHARD_INDEX: String(shard.index), Q_SHARD_COUNT: String(shard.count) }),
  };
  const shardResults = resultsDir !== undefined && shard !== undefined ? join(resultsDir, `shard-${String(shard.index).padStart(2, "0")}`) : resultsDir;
  return {
    task,
    name,
    ...(shardResults !== undefined && { resultsDir: shardResults }),
    spec: {
      execution: {
        container: { image, mounts, env },
        units: [{ id: "main", command: { kind: "argv", argv: ["bash", "-c", `set -e\ncp -a ${WORK_TARGET}/. ./\n${request.command}`] } }],
      },
      resources: { nodes: 1, tasks: 1, cpus_per_task: cpus, memory_bytes: String(memory * 1024 ** 3), time_limit_seconds: limit },
      scheduling: { name },
    },
  };
}

export async function submitCompute(config: QuestionConfig, request: ComputeRequest, sessionId?: string): Promise<Record<string, unknown>> {
  const count = integer(request.shards, 1, 1, 32, "shards");
  computeSpec(config, request, count > 1 ? { index: 0, count } : undefined);
  const group = `g-${randomUUID()}`;
  const records: JobRecord[] = [];
  for (let index = 0; index < count; index++) {
    const shard = count > 1 ? { index, count } : undefined;
    const built = computeSpec(config, request, shard);
    records.push(
      await submit(
        config,
        {
          kind: "compute", task: built.task, projectRoot: built.task, name: built.name, group,
          ...(sessionId !== undefined && { sessionId }), ...(shard !== undefined && { shard }), ...(built.resultsDir !== undefined && { resultsDir: built.resultsDir }),
          summary: { command: request.command, workdir: request.workdir, inputs: request.inputs ?? [], image: (built.spec.execution as { container: { image: string } }).container.image, resources: built.spec.resources },
        },
        built.spec,
      ),
    );
  }
  return {
    submitted: true,
    group,
    jobs: records.map((record) => ({ run_id: record.runId, ...(record.shard && { shard: record.shard.index }), state: record.facts?.state ?? "queued", run_directory: runDirectory(record), results_dir: record.resultsDir ?? null })),
    next: AFTER_SUBMIT,
  };
}

export async function computeStatus(config: QuestionConfig, runId: string, action: "status" | "logs" | "cancel", stream: "stdout" | "stderr" = "stdout"): Promise<Record<string, unknown>> {
  const record = loadJob(config, runId);
  if (record === undefined) throw new Error(`no job ${runId}`);
  if (action === "logs") {
    const reply = await jobLogs(config, record.ref, stream);
    return { run_id: runId, ...(reply.ok ? { logs: reply.result } : { error: reply.error }) };
  }
  if (action === "cancel") {
    const reply = await jobCancel(config, record.ref);
    return { run_id: runId, ...(reply.ok ? { cancelled: reply.result } : { error: reply.error }) };
  }
  const reply = await jobStatus(config, record.ref);
  return { run_id: runId, kind: record.kind, facts: jobFacts(reply.result) ?? record.facts ?? null, run_directory: runDirectory(record), results_dir: record.resultsDir ?? null, ...(reply.ok ? {} : { error: reply.error }) };
}

export function taskJobs(config: QuestionConfig, task: string): Record<string, unknown>[] {
  return allJobs(config)
    .filter((job) => job.task === resolve(task))
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))
    .map((job) => ({ run_id: job.runId, kind: job.kind, name: job.name, state: job.facts?.state ?? "submitted", exit_code: job.facts?.exitCode ?? null, submitted_at: job.submittedAt, ...(job.round && { round: `${job.round.mode} v${job.round.version} #${job.round.index}` }) }));
}
