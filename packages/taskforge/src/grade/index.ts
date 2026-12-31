/**
 * The grade part (spec §9): each round's verifier job in a fresh environment,
 * the reward it writes, the platform-failure / scientific-result distinction,
 * and ATIF export through Harbor's own converters.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { exportAtif } from "@tack/harness";
import type { TaskforgeConfig } from "../shared/config.js";
import { copyOutputs, runDirectory, submit, type JobRecord, type RoundRef } from "../shared/jobs.js";
import { stopOf } from "../shared/stop.js";
import { readJson, sha256File, writeJson, type Frozen } from "../shared/task.js";
import { packageFacts, reportedRound, roundDir, roundPackage, roundResult, verifierSpec, writeRound, type RoundResult } from "../solve/index.js";
import { listing } from "../flow/files.js";
import { CLAIM, argumentFiles } from "../flow/claims.js";
import { isObject } from "../flow/stage-inputs.js";
import { canonicalSha256 } from "../flow/json.js";
import { evaluationPath, validSample } from "../flow/validation.js";
import { RESULT_FILE } from "../solve/service.js";

/** The reward a verifier wrote: `reward.txt` (a number) or `reward.json` (`{"reward": x}` or one number). */
export function readReward(verifierDir: string): { reward?: number; reason?: string } {
  const txt = join(verifierDir, "reward.txt");
  const json = join(verifierDir, "reward.json");
  let value: unknown;
  if (existsSync(json)) {
    try {
      const parsed = JSON.parse(readFileSync(json, "utf8")) as unknown;
      if (isObject(parsed) && "score" in parsed && "reward" in parsed && parsed.score !== parsed.reward) return { reason: "conflicting score and reward" };
      value = isObject(parsed) ? parsed.reward ?? parsed.score : parsed;
    } catch {
      return { reason: "reward.json does not parse" };
    }
  } else if (existsSync(txt)) {
    const text = readFileSync(txt, "utf8").trim();
    if (!text) return { reason: "empty reward file" };
    value = Number(text);
  } else return { reason: "the verifier wrote no reward file" };
  if (typeof value !== "number" || !Number.isFinite(value)) return { reason: "the reward is not a finite number" };
  if (value !== -1 && (value < 0 || value > 1)) return { reason: `the reward ${value} is outside [0, 1]` };
  return { reward: value };
}

/**
 * Whether the agent actually ran. A missing CLI log, or a model/service error
 * before any completed turn (when the round did not simply run out of time),
 * is a platform failure: no score, no round used.
 */
export function platformFailure(runDir: string, solver: { termination?: string; mode?: string }): string | undefined {
  if (solver.mode === "oracle") return undefined;
  const logs = join(runDir, "logs", "agent");
  const codex = join(logs, "codex.jsonl");
  const claude = join(logs, "claude-code.txt");
  const file = existsSync(codex) ? codex : existsSync(claude) ? claude : undefined;
  if (file === undefined) return "the agent CLI left no log (it did not start)";
  const events = readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
  if (file === codex) {
    if (events.some((event) => event.type === "turn.completed")) return undefined;
    const failure = events.find((event) => event.type === "turn.failed" || event.type === "error");
    if (failure !== undefined && solver.termination !== "time_limit") {
      const message = (failure.error as { message?: string } | undefined)?.message ?? (failure.message as string | undefined) ?? "model service error";
      return `the model service failed before any completed turn: ${message}`;
    }
    if (events.length === 0 && solver.termination !== "time_limit") return "the agent CLI produced no events";
    return undefined;
  }
  const result = events.find((event) => event.type === "result");
  if (result === undefined) return solver.termination === "time_limit" ? undefined : "Claude Code produced no result";
  if (result.is_error === true && typeof result.result === "string" && /api error|rate limit|overloaded|authentication|usage limit/i.test(result.result) && Number(result.num_turns ?? 0) <= 1) {
    return `the model service failed: ${result.result.slice(0, 300)}`;
  }
  return undefined;
}

/**
 * What a round keeps of its solver's run directory. The solver writes there
 * itself, so only what is read later is taken, by name: never a verification/,
 * a round.json or a reward.
 *
 *   artifacts, logs                     the submission and the agent's own logs
 *   solver.json, usage.json, timing.txt how it ended and what it used
 *   the rest                            what to read when it failed
 */
const SOLVER_OUTPUTS = ["artifacts", "logs", "solver.json", "usage.json", "timing.txt", "removed-links.txt", "solve.stdout", "solve.stderr", "stdout", "stderr"];
/** What is kept of a verifier's run directory (verifierSpec writes it). */
const VERIFIER_OUTPUTS = ["verifier", "verifier.json", "test.stdout", "test.stderr", "stdout", "stderr"];

/** The solver job ended: keep its outputs and logs, then grade it in a separate verifier job. */
export async function settleSolver(config: TaskforgeConfig, job: JobRecord, known: RoundResult): Promise<void> {
  const round = job.round!;
  // The run is missing when the host stopped between recording the job and recording it in the round.
  const result: RoundResult = { ...known, solver_run: job.runId };
  copyOutputs(job, round.dir, SOLVER_OUTPUTS);
  const solver = readJson<{ exit_code?: number; elapsed_sec?: number; termination?: string; mode?: string }>(join(round.dir, "solver.json"));
  if (solver === undefined) {
    writeRound(round.dir, { ...result, status: "platform_failure", reason: `the solver job ended ${job.facts?.state ?? "?"} without a solver record (sandbox or runner fault)${ledgerError(job)}`, exit_code: job.facts?.exitCode ?? null });
    return;
  }
  const failure = solver.mode !== round.mode || !Number.isFinite(solver.elapsed_sec) || solver.elapsed_sec! < 0 ||
      (result.timeout_sec !== undefined && solver.termination !== "time_limit" && solver.elapsed_sec! > result.timeout_sec) ||
      !["finished", "time_limit"].includes(solver.termination ?? "") ? "invalid solver record" : platformFailure(round.dir, solver);
  const base = { ...result, termination: solver.termination, elapsed_sec: solver.elapsed_sec, exit_code: solver.exit_code ?? null };
  if (failure !== undefined) {
    writeRound(round.dir, { ...base, status: "platform_failure", reason: failure });
    return;
  }
  const frozen = roundPackage(job.task, round.version).frozen;
  if (frozen.digest !== result.package_digest) throw new Error("solver package changed before grading");
  if (frozen.task_toml.submission_format === "terminal-v1") {
    const probe = readJson<{ python: string; commands: string[]; packages: { name: string; version: string }[] }>(join(frozen.root, "environment/probe.json"))!;
    const facts = packageFacts(frozen);
    let usage: unknown;
    try { usage = readJson(join(round.dir, "usage.json")); } catch { usage = undefined; }
    const info = isObject(usage) ? usage.environment : undefined;
    const commands = isObject(info) ? info.commands : undefined;
    const versions = isObject(info) ? info.packages : undefined;
    if (!isObject(usage) || !isObject(info) || info.system !== "Linux" || typeof info.python !== "string" || !info.python.startsWith(`${probe.python}.`) ||
        typeof info.arch !== "string" || typeof info.start_sec !== "number" || !Number.isFinite(info.start_sec) || info.start_sec < 0 ||
        !isObject(commands) || probe.commands.some((name) => typeof commands[name] !== "string" || !commands[name]) ||
        !isObject(versions) || probe.packages.some((dep) => versions[dep.name] !== dep.version) ||
        typeof usage.cpu_sec !== "number" || !Number.isFinite(usage.cpu_sec) || usage.cpu_sec < 0 ||
        typeof usage.peak_kib !== "number" || !Number.isSafeInteger(usage.peak_kib) || usage.peak_kib <= 0) {
      writeRound(round.dir, { ...base, status: "platform_failure", reason: "missing or invalid environment probe and resource measurements" });
      return;
    }
    base.environment = info;
    base.cpu_sec = usage.cpu_sec;
    base.peak_kib = usage.peak_kib;
    if (isObject(usage.rejected)) {
      base.submission_error = String(usage.rejected.reason);
      if (Array.isArray(usage.rejected.files)) base.rejected_files = usage.rejected.files.map(String);
    }
    if (base.mode === "oracle" && (usage.cpu_sec > facts.cpus * (base.timeout_sec ?? facts.agentTimeout) || usage.peak_kib > facts.memoryMb * 1024)) {
      writeRound(round.dir, { ...base, status: "platform_failure", budget_exceeded: true, reason: "control exceeded CPU or memory budget" });
      return;
    }
  }
  const plan = verifierSpec(config, job.task, frozen, round.dir);
  const submission = join(round.dir, "artifacts");
  if (!existsSync(submission)) {
    writeRound(round.dir, { ...base, status: "platform_failure", reason: "submission directory was not staged" });
    return;
  }
  const files = listing(submission);
  base.submission_sha256 = canonicalSha256(files);
  base.submitted = files.some((file) => file.size > 0);
  const task = frozen.task_toml.task;
  if (isObject(task) && typeof task.name === "string") base.task_name = task.name;
  base.trial_name = `v${round.version}-${round.mode}-${round.index}`;
  base.started_at = job.submittedAt;
  if (stopOf(job.task) !== undefined) {
    writeRound(round.dir, { ...base, status: "pending_verifier", reason: "the task was stopped before grading" });
    return;
  }
  // The key names the solver job, so asking again cannot start a second verifier.
  let verifier;
  try {
    verifier = await submit(config, { kind: "verifier", task: job.task, projectRoot: join(round.dir, "verifier-job"), name: String((plan.spec.scheduling as { name: string }).name), round, summary: plan.summary, ...(job.sessionId !== undefined && { sessionId: job.sessionId }) }, plan.spec, `q-verify-${job.runId}`);
  } catch (error) {
    writeRound(round.dir, { ...base, status: "pending_verifier", verifier_unrun: true, reason: `verifier submission failed: ${errorText(error)}` });
    return;
  }
  writeRound(round.dir, { ...base, status: "grading", verifier_run: verifier.runId });
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const ledgerError = (job: JobRecord): string => (job.facts?.error === undefined ? "" : `: ${job.facts.error}`);

/** What the verifier's `timeout` exits with when it stops the grader. */
const VERIFIER_TIMEOUT = [124, 137];

/**
 * The grade of a finished verifier job. The reward file is the grade whatever
 * test.sh exits with (Harbor's rule): many graders write 0 and then exit 1, and
 * refusing those would drop exactly the failing samples.
 */
function verifierReward(target: string, exit: number): ReturnType<typeof readReward> {
  if (VERIFIER_TIMEOUT.includes(exit)) return { reason: "the verifier timed out" };
  const read = readReward(join(target, "verifier"));
  return read.reward === undefined && exit !== 0 ? { reason: `${read.reason} (test.sh exited ${exit})` } : read;
}

/** The verifier job ended without running test.sh to its end: the platform's fault, so the round keeps its sealed submission for another one. */
function verifierUnrun(round: RoundRef, job: JobRecord, result: RoundResult): void {
  const reason = job.ref.run_id === undefined ? "the cluster did not take the verifier job once it had a place" : `the verifier job ended ${job.facts?.state ?? "?"} before test.sh did${ledgerError(job)}`;
  writeRound(round.dir, { ...result, status: "pending_verifier", verifier_unrun: true, verifier_run: undefined, reason });
}

/** The verifier job ended: read the reward from what this job wrote, never from an earlier one's or the solver's files. */
export function settleVerifier(job: JobRecord): void {
  const round = job.round!;
  const result = roundResult(round.dir)!;
  const target = join(round.dir, "verification", job.runId);
  if (existsSync(runDirectory(job))) {
    rmSync(target, { recursive: true, force: true });
    copyOutputs(job, target, VERIFIER_OUTPUTS);
  }
  if (result.submission_sha256 !== canonicalSha256(listing(join(round.dir, "artifacts")))) {
    writeRound(round.dir, { ...result, status: "grading_failed", reason: "submission changed during grading" });
    return;
  }
  const exit = readJson<{ exit_code: number }>(join(target, "verifier.json"))?.exit_code;
  if (exit === undefined) return verifierUnrun(round, job, result);
  const reward = verifierReward(target, exit);
  if (reward.reward === -1 && result.mode === "blind" && result.termination === "finished") {
    try {
      const pkg = roundPackage(job.task, round.version);
      const execution = pkg.config.execution;
      const grade = readJson<{ status: string; score: number }>(join(target,"verifier","grade.json"));
      if (!isObject(execution) || execution.question_type !== "inverse-synthesis" || grade?.status !== CLAIM ||
          grade.score !== -1 || pkg.frozen.digest !== result.package_digest) throw new Error("invalid impossibility marker");
      argumentFiles(join(round.dir, "artifacts", "outputs"));
      writeRound(round.dir, { ...result, status:"claim", reward:-1, score:-1, finished_at: job.settledAt ?? new Date().toISOString() });
      return;
    } catch {
      reward.reason = "missing or invalid impossibility evidence";
    }
  }
  if (reward.reward === undefined || reward.reward === -1) {
    writeRound(round.dir, { ...result, status: "grading_failed", reason: `${reward.reason ?? "invalid reward"} (verifier job ${job.facts?.state ?? "?"}; see verification/${job.runId}/test.stderr)` });
    return;
  }
  writeRound(round.dir, { ...result, status: "scored", reward: reward.reward, score: reward.reward, finished_at: job.settledAt ?? new Date().toISOString() });
}

/** Run a verifier on a round's sealed submission. `retryCost`: the core seconds the round is charged for one that did not run. */
export async function regrade(config: TaskforgeConfig, task: string, frozen: Frozen, result: RoundResult, batch: string, sessionId?: string, retryCost?: number): Promise<Record<string, unknown>> {
  const { id, version, mode, round: index } = result;
  const dir = roundDir(task, version, mode, index);
  const plan = verifierSpec(config, task, frozen, dir);
  if (result.submission_sha256 !== canonicalSha256(listing(join(dir, "artifacts")))) throw new Error("submission changed before regrading");
  const job = await submit(config, { kind: "verifier", task, projectRoot: join(dir, `verifier-job-${Date.now().toString(36)}`), name: String((plan.spec.scheduling as { name: string }).name), round: { id, version, mode, batch, index, dir }, summary: plan.summary, ...(sessionId !== undefined && { sessionId }) }, plan.spec);
  writeRound(dir, {
    ...result, batch, status: "grading", reason: undefined, verifier_run: job.runId, verifier_unrun: undefined,
    ...(retryCost !== undefined && { verifier_retries: (result.verifier_retries ?? 0) + 1, core_seconds_reserved: result.core_seconds_reserved! + retryCost }),
  });
  rmSync(join(dir, RESULT_FILE), { force: true });
  return { regrading: true, round: index, verifier_run: job.runId, next: "End your turn; a message arrives when grading ends." };
}

// ── ATIF ────────────────────────────────────────────────────────────────────

/** Every trajectory of a task — controller sessions and blind rounds — to ATIF by Harbor's converters, validated. */
export async function exportTaskAtif(config: TaskforgeConfig, task: string): Promise<Record<string, unknown>> {
  const out = join(task, "atif");
  type Exported = { kind: string; valid: boolean; steps: number; out: string | null; errors: string[]; record?: string; version?: string; round?: string; [key: string]: unknown };
  const results: Exported[] = [];
  const records = join(task, "records");
  if (existsSync(records)) {
    for (const name of readdirSync(records).sort()) {
      const info = readJson<{ harness?: string; model?: string }>(join(records, name, "session.json"));
      if (info?.harness === undefined) continue;
      const result = await exportAtif(config.harborPython, info.harness, join(records, name), join(out, `session-${name}.atif.json`), info.model ?? undefined).catch((error: unknown) => ({ valid: false, errors: [String(error)], steps: 0, out: null }));
      results.push({ kind: "session", record: name, harness: info.harness, ...result });
    }
  }
  const artifacts = join(task, "artifacts");
  const revisions = existsSync(artifacts) ? readdirSync(artifacts).sort().flatMap((id) => readdirSync(join(artifacts, id)).filter((name) => /^v\d+$/.test(name)).sort().map((version) => ({ version, dir: join(artifacts, id, version) }))) : [];
  for (const { version, dir: revision } of revisions) {
    const modeDir = join(revision, "trace", "validation", "service", "blind");
    if (!existsSync(modeDir)) continue;
    const reportPath = evaluationPath(revision);
    const report = readJson<{ models: { model: string }[]; attempts: RoundResult[] }>(reportPath);
    const index: { round: number; path: string; sha256: string; result_sha256: string }[] = [];
    for (const round of readdirSync(modeDir).filter((name) => /^round-\d+$/.test(name)).sort()) {
      const dir = join(modeDir, round);
      const result = roundResult(dir);
      if (result?.harness === undefined) continue;
      let file = join(out, `${version}-${round}.atif.json`);
      const scored = validSample(result);
      if (scored) {
        const modelIndex = report?.models.findIndex((m) => m.model === result.model) ?? -1;
        if (modelIndex < 0 || !result.attempt) throw new Error("round is not bound to an evaluation model and attempt");
        const slug = result.model!.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 64);
        const folder = join(out, version, "trajectories", `model-${String(modelIndex + 1).padStart(3, "0")}-${slug}`, `attempt-${String(result.attempt).padStart(3, "0")}`);
        mkdirSync(folder, { recursive: true });
        file = join(folder, "trajectory.json");
      } else if (!existsSync(join(dir, "logs", "agent"))) continue;
      const atif = await exportAtif(config.harborPython, result.harness, join(dir, "logs", "agent"), file, result.model).catch((error: unknown) => ({ valid: false, errors: [String(error)], steps: 0, out: null }));
      if (scored && atif.valid && existsSync(file)) {
        const resultFile = join(file, "..", "result.json");
        writeJson(resultFile, reportedRound(result));
        index.push({ round: result.round, path: relative(join(out, version), file), sha256: sha256File(file), result_sha256: sha256File(resultFile) });
      }
      results.push({ kind: "blind", version, round, model: result.model, attempt: result.attempt, reward: result.reward ?? null, status: result.status, ...atif });
    }
    if (report) writeJson(join(out, version, "index.json"), { evaluation_sha256: sha256File(reportPath), entries: index });
  }
  const metrics = results.map((item) => {
    const path = item.out;
    const doc = path ? readJson<{ final_metrics?: Record<string, unknown> }>(path) : undefined;
    return { ...item, final_metrics: doc?.final_metrics ?? null };
  });
  writeJson(join(out, "summary.json"), { exported_at: new Date().toISOString(), trajectories: metrics });
  return { exported: metrics.length, all_valid: metrics.every((item) => item.valid === true), summary: relative(task, join(out, "summary.json")), trajectories: metrics.map((item) => ({ kind: item.kind, ...(item.record !== undefined && { record: item.record }), ...(item.round !== undefined && { round: `${String(item.version)}/${String(item.round)}` }), valid: item.valid, steps: item.steps })) };
}
