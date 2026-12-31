/**
 * The grade part (spec §9): each round's verifier job in a fresh environment,
 * the reward it writes, the platform-failure / scientific-result distinction,
 * the batch verdict against the task's threshold, and ATIF export through
 * Harbor's own converters.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { exportAtif } from "@tack/harness";
import type { TaskforgeConfig } from "../shared/config.js";
import { addNotice, batchJobsOf, copyOutputs, loadJob, runDirectory, saveJob, submit, type JobRecord, type RoundRef } from "../shared/jobs.js";
import { stopOf } from "../shared/stop.js";
import { appendJsonl, readJson, sha256File, writeJson } from "../shared/task.js";
import { boundRound, packageFacts, reportedRound, roundDirs, roundPackage, roundResult, roundsRoot, serviceDir, verifierSpec, writeRound, type RoundResult } from "../solve/index.js";
import { listing } from "../flow/files.js";
import { CLAIM, argumentFiles } from "../flow/claims.js";
import { isObject } from "../flow/stage-inputs.js";
import { canonicalSha256 } from "../flow/json.js";
import { FULL_MARKS, evaluationPath, validSample } from "../flow/validation.js";
import { RESULT_FILE, verificationDir, writeStage04Results } from "../solve/service.js";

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
export async function settleSolver(config: TaskforgeConfig, job: JobRecord): Promise<void> {
  const round = job.round!;
  const known = boundRound(job);
  // Already sent to its verifier by a pass that ended before it could say so.
  if (known?.status === "grading" && known.verifier_run !== undefined && loadJob(config, known.verifier_run) !== undefined) return;
  const result: RoundResult = {
    ...(known ?? { round: round.index, mode: round.mode, version: round.version, batch: round.batch, status: "running", package_digest: String(job.summary.package_digest) }),
    // Missing when the host stopped between recording the job and recording it in the round.
    solver_run: known?.solver_run ?? job.runId,
  };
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
  if (result.task_config_sha256) {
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
  }
  // The key names the solver job, so asking again cannot start a second verifier; after a refusal it is a new request.
  const refused = job.verifierRefused ?? 0;
  let verifier;
  try {
    verifier = await submit(config, { kind: "verifier", task: job.task, projectRoot: join(round.dir, "verifier-job"), name: String((plan.spec.scheduling as { name: string }).name), round, summary: plan.summary, ...(job.sessionId !== undefined && { sessionId: job.sessionId }) }, plan.spec, `q-verify-${job.runId}-${refused}`);
  } catch (error) {
    job.verifierRefused = refused + 1;
    saveJob(config, job);
    if (!result.task_config_sha256) throw error;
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

/** The verifier job ended without running test.sh to its end: the platform's fault, so a planned round keeps its sealed submission for another one. */
function verifierUnrun(round: RoundRef, job: JobRecord, result: RoundResult): void {
  const reason = job.ref.run_id === undefined ? "the cluster did not take the verifier job once it had a place" : `the verifier job ended ${job.facts?.state ?? "?"} before test.sh did${ledgerError(job)}`;
  writeRound(round.dir, result.task_config_sha256
    ? { ...result, status: "pending_verifier", verifier_unrun: true, verifier_run: undefined, reason }
    : { ...result, status: "grading_failed", reason: `${reason}; regrade the round` });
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
  if (result.submission_sha256 && result.submission_sha256 !== canonicalSha256(listing(join(round.dir, "artifacts")))) {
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

export interface BatchVerdict {
  version: number;
  mode: "blind" | "oracle";
  batch: string;
  threshold: number;
  rounds: RoundResult[];
  /** blind: needs_analysis | continue_blind | blind_resisted | needs_review; oracle: calibrated | calibration_failed */
  routing: string;
  max?: number;
  mean?: number;
  valid_rounds: number;
  total_valid_rounds: number;
  required_rounds: number;
}

/** When every round of a batch has an outcome: the verdict, kept in the revision's service directory and sent to the session. */
export function batchVerdict(task: string, version: number, mode: "blind" | "oracle", batch: string): BatchVerdict | undefined {
  const pkg = roundPackage(task);
  const all = roundDirs(task, version, mode).map((dir) => roundResult(dir)).filter((item): item is RoundResult => item !== undefined);
  const rounds = all.filter((item) => item.batch === batch);
  if (rounds.length === 0 || rounds.some((item) => item.status === "running" || item.status === "grading")) return undefined;
  const scored = rounds.filter(validSample);
  const rewards = scored.map((item) => item.reward!);
  const totalValid = all.filter(validSample).length;
  const threshold = pkg.threshold;
  let routing: string;
  if (mode === "oracle") routing = rewards.length > 0 && rewards.every((value) => value >= FULL_MARKS) ? "calibrated" : "calibration_failed";
  else if (rounds.some((item) => item.status === "grading_failed" || item.status === "claim")) routing = "needs_review";
  else if (rewards.some((value) => value > threshold)) routing = "needs_analysis";
  else if (totalValid >= pkg.rounds) routing = "blind_resisted";
  else routing = "continue_blind";
  return {
    version, mode, batch, threshold, rounds, routing, valid_rounds: scored.length, total_valid_rounds: totalValid, required_rounds: pkg.rounds,
    ...(rewards.length > 0 && { max: Math.max(...rewards), mean: rewards.reduce((sum, value) => sum + value, 0) / rewards.length }),
  };
}

const ROUTING_TEXT: Record<string, string> = {
  calibrated: "The reference solution scores full marks: the grader accepts the intended answer.",
  calibration_failed: "The reference solution does not score full marks: fix the grader, the solution or the package contract in this version (it is not a new version), freeze again and recalibrate.",
  needs_review: "A round could not be graded: this is an execution or grading defect, not a scientific result. Fix it in the current version, keeping round numbers, then regrade or rerun.",
  needs_analysis: "A valid score is above the threshold: stop blind rounds and analyse why it was solved (do not change the package during the analysis), then reconstruct the question as a new version.",
  continue_blind: "All valid scores are at or below the threshold and rounds remain: run the remaining rounds with fresh solvers.",
  blind_resisted: "Every required round is at or below the threshold. Low scores alone prove nothing: read the submissions and decide whether they reflect real difficulty, an unsolvable task, missing public information or an evaluation defect, in the whole-question scientific review.",
};

/** Where a batch's verdict is kept: the service directory of the revision. */
function verdictPath(task: string, verdict: Pick<BatchVerdict, "version" | "mode" | "batch">): string {
  return join(serviceDir(task, verdict.version), "verdicts", `v${verdict.version}-${verdict.mode}-${verdict.batch}.json`);
}

export function verdictNotice(task: string, verdict: BatchVerdict, stage04: string[] = []): string {
  const lines = verdict.rounds.map((round) => {
    const where = relative(task, join(roundsRoot(task, round.version, round.mode), `round-${String(round.round).padStart(2, "0")}`));
    if (round.status === "scored") return `- round ${round.round}: reward ${round.reward} (${round.termination ?? "?"}, ${round.elapsed_sec ?? "?"} s) — ${where}`;
    return `- round ${round.round}: ${round.status} — ${round.reason ?? ""} — ${where}`;
  });
  const failures = verdict.rounds.filter((round) => round.status === "platform_failure").length;
  return [
    `[question] ${verdict.mode === "oracle" ? "Calibration" : "Blind"} batch ${verdict.batch} of v${verdict.version} has ended.`,
    ...lines,
    verdict.mode === "blind" ? `Threshold ${verdict.threshold}; valid rounds of v${verdict.version} so far: ${verdict.total_valid_rounds}/${verdict.required_rounds}.` : "",
    failures > 0 ? `${failures} round(s) were platform failures: they have no score and do not use up a round; rerun them after checking the cause.` : "",
    `Routing: ${verdict.routing}. ${verdict.rounds.some((r) => r.status === "claim") ? "Hand off the impossibility argument for separate adjudication." : ROUTING_TEXT[verdict.routing] ?? ""}`,
    `Each round keeps the submission (artifacts/), the solver's own logs (logs/agent/), and the grading (verification/<verifier run>/). The verdict is in ${relative(task, verdictPath(task, verdict))}.`,
    stage04.length > 0 ? `Stage04 result files of the service, in round order (record each with taskforge_blind action=record result=<file> unless already recorded, review the submissions, then taskforge_blind action=decide):\n${stage04.map((path) => `- ${path}`).join("\n")}` : "",
  ].filter((line) => line !== "").join("\n");
}

/** After a round changed: if its batch is complete, tell the session and record the verdict, once. The notice comes first: a host that stops between the two writes the same notice again. */
export function finishBatch(config: TaskforgeConfig, job: JobRecord): void {
  const round = job.round!;
  const verdict = batchVerdict(job.task, round.version, round.mode, round.batch);
  if (verdict === undefined) return;
  const path = verdictPath(job.task, verdict);
  if (existsSync(path)) return;
  const stage04 = round.mode === "blind" ? writeStage04Results(job.task, round.version) : [];
  const sessionId = batchJobsOf(config, job.task, round.batch).find((item) => item.sessionId !== undefined)?.sessionId;
  addNotice(config, sessionId, job.task, verdictNotice(job.task, verdict, stage04), `verdict:v${verdict.version}-${verdict.mode}-${verdict.batch}`);
  writeJson(path, verdict);
  appendJsonl(join(path, "..", "verdicts.jsonl"), { at: new Date().toISOString(), ...verdict });
}

/** Rerun the verifier of a round on the same sealed submission (after fixing a grading defect in this version). `retryCost`: the core seconds a planned round is charged for a verifier that did not run. */
export async function regrade(config: TaskforgeConfig, task: string, version: number, mode: "blind" | "oracle", roundNumber: number, sessionId?: string, plannedBatch?: string, retryCost?: number): Promise<Record<string, unknown>> {
  const dir = roundDirs(task, version, mode).find((item) => item.endsWith(`round-${String(roundNumber).padStart(2, "0")}`));
  if (dir === undefined) throw new Error(`no ${mode} round ${roundNumber} of v${version}`);
  const result = roundResult(dir);
  if (result === undefined || (plannedBatch ? result.status !== "pending_verifier" : !!result.task_config_sha256 || !["scored", "grading_failed"].includes(result.status))) throw new Error(`round ${roundNumber} is ${result?.status ?? "unknown"}; only a graded round can be regraded`);
  const frozen = roundPackage(task, version).frozen;
  if (frozen.digest !== result.package_digest) throw new Error("the package changed since this round; regrading would mix versions");
  const plan = verifierSpec(config, task, frozen, dir);
  if (plannedBatch && result.submission_sha256 !== canonicalSha256(listing(join(dir, "artifacts")))) throw new Error("submission changed before regrading");
  const batch = plannedBatch ?? `${result.batch}-regrade-${Date.now().toString(36)}`;
  const id = result.id ?? randomUUID();
  const round = { id, version, mode, batch, index: roundNumber, dir };
  const job = await submit(config, { kind: "verifier", task, projectRoot: join(dir, `verifier-job-${Date.now().toString(36)}`), name: String((plan.spec.scheduling as { name: string }).name), round, summary: plan.summary, ...(sessionId !== undefined && { sessionId }) }, plan.spec);
  writeRound(dir, {
    ...result, id, batch, status: "grading", reason: undefined, verifier_run: job.runId, verifier_unrun: undefined,
    ...(retryCost !== undefined && { verifier_retries: (result.verifier_retries ?? 0) + 1, core_seconds_reserved: result.core_seconds_reserved! + retryCost }),
  });
  rmSync(join(dir, RESULT_FILE), { force: true });
  saveJob(config, job);
  return { regrading: true, round: roundNumber, verifier_run: job.runId, next: "End your turn; a message arrives when grading ends." };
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
      if (result.task_config_sha256 && scored) {
        const modelIndex = report?.models.findIndex((m) => m.model === result.model) ?? -1;
        if (modelIndex < 0 || !result.attempt) throw new Error("round is not bound to an evaluation model and attempt");
        const slug = result.model!.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 64);
        const folder = join(out, version, "trajectories", `model-${String(modelIndex + 1).padStart(3, "0")}-${slug}`, `attempt-${String(result.attempt).padStart(3, "0")}`);
        mkdirSync(folder, { recursive: true });
        file = join(folder, "trajectory.json");
      } else if (!existsSync(join(dir, "logs", "agent"))) continue;
      const atif = await exportAtif(config.harborPython, result.harness, join(dir, "logs", "agent"), file, result.model).catch((error: unknown) => ({ valid: false, errors: [String(error)], steps: 0, out: null }));
      if (result.task_config_sha256 && scored && atif.valid && existsSync(file)) {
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
