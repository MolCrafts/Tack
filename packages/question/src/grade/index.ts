/**
 * The grade part (spec §9): each round's verifier job in a fresh environment,
 * the reward it writes, the platform-failure / scientific-result distinction,
 * the batch verdict against the task's threshold, process and package reviews
 * with fixed questions, and ATIF export through Harbor's own converters.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { exportAtif } from "@tack/harness";
import type { QuestionConfig } from "../shared/config.js";
import { addNotice, batchJobsOf, copyRun, saveJob, submit, type JobRecord } from "../shared/jobs.js";
import { appendJsonl, isFlowTask, readJson, writeJson } from "../shared/task.js";
import { roundDirs, roundLimits, roundPackage, roundResult, roundsRoot, serviceDir, verifierSpec, writeRound, type RoundResult } from "../solve/index.js";
import { RESULT_FILE, writeStage04Results } from "../solve/service.js";
import { reviewQuestions } from "../shared/guidance.js";

/** The reward a verifier wrote: `reward.txt` (a number) or `reward.json` (`{"reward": x}` or one number). */
export function readReward(verifierDir: string): { reward?: number; reason?: string } {
  const txt = join(verifierDir, "reward.txt");
  const json = join(verifierDir, "reward.json");
  let value: unknown;
  if (existsSync(json)) {
    try {
      const parsed = JSON.parse(readFileSync(json, "utf8")) as unknown;
      value = typeof parsed === "number" ? parsed : (parsed as Record<string, unknown>).reward ?? Object.values(parsed as Record<string, unknown>).find((item) => typeof item === "number");
    } catch {
      return { reason: "reward.json does not parse" };
    }
  } else if (existsSync(txt)) value = Number(readFileSync(txt, "utf8").trim());
  else return { reason: "the verifier wrote no reward file" };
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

/** The solver job ended: keep its outputs and logs, then grade it in a separate verifier job. */
export async function settleSolver(config: QuestionConfig, job: JobRecord): Promise<void> {
  const round = job.round!;
  const result = roundResult(round.dir) ?? { round: round.index, mode: round.mode, version: round.version, batch: round.batch, status: "running" as const };
  copyRun(job, round.dir);
  const solver = readJson<{ exit_code?: number; elapsed_sec?: number; termination?: string; mode?: string }>(join(round.dir, "solver.json"));
  if (solver === undefined) {
    writeRound(round.dir, { ...result, status: "platform_failure", reason: `the solver job ended ${job.facts?.state ?? "?"} without a solver record (sandbox or runner fault)`, exit_code: job.facts?.exitCode ?? null });
    return;
  }
  const failure = platformFailure(round.dir, solver);
  const base = { ...result, termination: solver.termination, elapsed_sec: solver.elapsed_sec, exit_code: solver.exit_code ?? null };
  if (failure !== undefined) {
    writeRound(round.dir, { ...base, status: "platform_failure", reason: failure });
    return;
  }
  const frozen = roundPackage(job.task, round.version).frozen;
  const plan = verifierSpec(config, job.task, frozen, round.dir);
  const verifier = await submit(config, { kind: "verifier", task: job.task, projectRoot: join(round.dir, "verifier-job"), name: String((plan.spec.scheduling as { name: string }).name), round, summary: plan.summary, ...(job.sessionId !== undefined && { sessionId: job.sessionId }) }, plan.spec);
  writeRound(round.dir, { ...base, status: "grading", verifier_run: verifier.runId });
}

/** The verifier job ended: read the reward. */
export function settleVerifier(job: JobRecord): void {
  const round = job.round!;
  const result = roundResult(round.dir)!;
  const target = join(round.dir, "verification");
  copyRun(job, target);
  const reward = readReward(join(target, "verifier"));
  if (reward.reward === undefined) {
    writeRound(round.dir, { ...result, status: "grading_failed", reason: `${reward.reason ?? "no reward"} (verifier job ${job.facts?.state ?? "?"}; see verification/test.stderr)` });
    return;
  }
  writeRound(round.dir, { ...result, status: "scored", reward: reward.reward });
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

/** When every round of a batch has an outcome: the verdict, written to grading/ and sent to the session. */
export function batchVerdict(task: string, version: number, mode: "blind" | "oracle", batch: string): BatchVerdict | undefined {
  const pkg = roundLimits(task);
  const all = roundDirs(task, version, mode).map((dir) => roundResult(dir)).filter((item): item is RoundResult => item !== undefined);
  const rounds = all.filter((item) => item.batch === batch);
  if (rounds.length === 0 || rounds.some((item) => item.status === "running" || item.status === "grading")) return undefined;
  const scored = rounds.filter((item) => item.status === "scored" && item.reward !== -1);
  const rewards = scored.map((item) => item.reward!);
  const totalValid = all.filter((item) => item.status === "scored" && item.reward !== -1).length;
  const threshold = pkg.threshold;
  let routing: string;
  if (mode === "oracle") routing = rewards.length > 0 && rewards.every((value) => value >= 0.999) ? "calibrated" : "calibration_failed";
  else if (rounds.some((item) => item.status === "grading_failed")) routing = "needs_review";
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

/** Where a batch's verdict is kept: grading/ of a batch task, the service directory of a flow revision. */
function verdictPath(task: string, verdict: Pick<BatchVerdict, "version" | "mode" | "batch">): string {
  const name = `v${verdict.version}-${verdict.mode}-${verdict.batch}.json`;
  return isFlowTask(task) ? join(serviceDir(task, verdict.version), "verdicts", name) : join(task, "grading", name);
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
    `Routing: ${verdict.routing}. ${ROUTING_TEXT[verdict.routing] ?? ""}`,
    `Each round keeps the submission (artifacts/), the solver's own logs (logs/agent/), and the grading (verification/). The verdict is in ${relative(task, verdictPath(task, verdict))}.`,
    stage04.length > 0 ? `Stage04 result files of the service, in round order (record each with q_blind action=record result=<file> unless already recorded, review the submissions, then q_blind action=decide):\n${stage04.map((path) => `- ${path}`).join("\n")}` : "",
  ].filter((line) => line !== "").join("\n");
}

/** After a round changed: if its batch is complete, record the verdict and tell the session once. */
export function finishBatch(config: QuestionConfig, job: JobRecord): void {
  const round = job.round!;
  const verdict = batchVerdict(job.task, round.version, round.mode, round.batch);
  if (verdict === undefined) return;
  const path = verdictPath(job.task, verdict);
  if (existsSync(path)) return;
  writeJson(path, verdict);
  appendJsonl(join(path, "..", "verdicts.jsonl"), { at: new Date().toISOString(), ...verdict });
  const stage04 = isFlowTask(job.task) && round.mode === "blind" ? writeStage04Results(job.task, round.version) : [];
  const sessionId = batchJobsOf(config, job.task, round.batch).find((item) => item.sessionId !== undefined)?.sessionId;
  addNotice(config, sessionId, job.task, verdictNotice(job.task, verdict, stage04));
}

/** Rerun the verifier of a round on the same sealed submission (after fixing a grading defect in this version). */
export async function regrade(config: QuestionConfig, task: string, version: number, mode: "blind" | "oracle", roundNumber: number, sessionId?: string): Promise<Record<string, unknown>> {
  const dir = roundDirs(task, version, mode).find((item) => item.endsWith(`round-${String(roundNumber).padStart(2, "0")}`));
  if (dir === undefined) throw new Error(`no ${mode} round ${roundNumber} of v${version}`);
  const result = roundResult(dir);
  if (result === undefined || !["scored", "grading_failed"].includes(result.status)) throw new Error(`round ${roundNumber} is ${result?.status ?? "unknown"}; only a graded round can be regraded`);
  const frozen = roundPackage(task, version).frozen;
  if (frozen.digest !== result.package_digest) throw new Error("the package changed since this round; regrading would mix versions");
  const plan = verifierSpec(config, task, frozen, dir);
  const batch = `${result.batch}-regrade-${Date.now().toString(36)}`;
  const round = { version, mode, batch, index: roundNumber, dir };
  const job = await submit(config, { kind: "verifier", task, projectRoot: join(dir, `verifier-job-${Date.now().toString(36)}`), name: String((plan.spec.scheduling as { name: string }).name), round, summary: plan.summary, ...(sessionId !== undefined && { sessionId }) }, plan.spec);
  writeRound(dir, { ...result, batch, status: "grading", verifier_run: job.runId });
  rmSync(join(dir, RESULT_FILE), { force: true });
  saveJob(config, job);
  return { regrading: true, round: roundNumber, verifier_run: job.runId, next: "End your turn; a message arrives when grading ends." };
}

// ── Reviews ─────────────────────────────────────────────────────────────────

/** Fixed review questions; answers must cite concrete text, files or evidence. */
/** Review kinds; their questions are TaskFoundry's own (see shared/guidance.ts). */
export const REVIEW_TITLES: Record<string, string> = {
  package: "整包审核（先读题面）",
  success: "盲解超过阈值的原因分析（只分析，不改题包）",
  reconstruction: "下一版本的科学重构",
  blind_process: "逐轮盲解过程复核",
  whole_question: "盲解后的整题科学审核",
};

export function saveReview(task: string, request: { kind: string; subject: string; answers: { question: number; answer: string; evidence?: string[] }[]; decision?: string }): Record<string, unknown> {
  const title = REVIEW_TITLES[request.kind];
  if (title === undefined) throw new Error(`kind must be one of ${Object.keys(REVIEW_TITLES).join(", ")}`);
  const review = { title, questions: reviewQuestions(request.kind, task) };
  const missing = review.questions.map((_, index) => index + 1).filter((number) => !request.answers.some((answer) => answer.question === number && answer.answer.trim().length >= 40));
  if (missing.length > 0) throw new Error(`answer every question with substance (at least a few sentences, citing evidence); missing or too short: ${missing.join(", ")}`);
  const stamp = new Date().toISOString();
  const record = { kind: request.kind, title: review.title, subject: request.subject, decision: request.decision ?? null, at: stamp, answers: request.answers.map((answer) => ({ ...answer, text: review.questions[answer.question - 1] })) };
  const path = join(task, "grading", "reviews", `${stamp.replace(/[:.]/g, "-")}-${request.kind}.json`);
  writeJson(path, record);
  return { saved: relative(task, path), kind: request.kind, decision: record.decision };
}

// ── ATIF ────────────────────────────────────────────────────────────────────

/** Every trajectory of a task — controller sessions and blind rounds — to ATIF by Harbor's converters, validated. */
export async function exportTaskAtif(config: QuestionConfig, task: string): Promise<Record<string, unknown>> {
  const out = join(task, "grading", "atif");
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
  const blind = join(task, "blind");
  if (existsSync(blind)) {
    for (const version of readdirSync(blind).sort()) {
      const modeDir = join(blind, version, "blind");
      if (!existsSync(modeDir)) continue;
      for (const round of readdirSync(modeDir).sort()) {
        const dir = join(modeDir, round);
        const result = roundResult(dir);
        if (result?.harness === undefined || !existsSync(join(dir, "logs", "agent"))) continue;
        const atif = await exportAtif(config.harborPython, result.harness, join(dir, "logs", "agent"), join(out, `${version}-${round}.atif.json`), result.model).catch((error: unknown) => ({ valid: false, errors: [String(error)], steps: 0, out: null }));
        results.push({ kind: "blind", version, round, reward: result.reward ?? null, status: result.status, ...atif });
      }
    }
  }
  const metrics = results.map((item) => {
    const path = item.out;
    const doc = path ? readJson<{ final_metrics?: Record<string, unknown> }>(path) : undefined;
    return { ...item, final_metrics: doc?.final_metrics ?? null };
  });
  writeJson(join(out, "summary.json"), { exported_at: new Date().toISOString(), trajectories: metrics });
  return { exported: metrics.length, all_valid: metrics.every((item) => item.valid === true), summary: relative(task, join(out, "summary.json")), trajectories: metrics.map((item) => ({ kind: item.kind, ...(item.record !== undefined && { record: item.record }), ...(item.round !== undefined && { round: `${String(item.version)}/${String(item.round)}` }), valid: item.valid, steps: item.steps })) };
}
