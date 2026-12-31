/** Carries a validation plan out: one step (plan.ts) after each settled job, called
 * by the watcher. A resumed run fills missing slots, never a scored slot. */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRunContract } from "../flow/author.js";
import { recordServiceResults } from "../flow/blind.js";
import { fileSha256, listing } from "../flow/files.js";
import { canonicalSha256 } from "../flow/json.js";
import type { Obj } from "../flow/stage-inputs.js";
import { evaluationPath, failedRun, terminalFiles, validSample } from "../flow/validation.js";
import { regrade } from "../grade/index.js";
import type { TaskforgeConfig } from "../shared/config.js";
import { addNotice } from "../shared/jobs.js";
import { refuseStopped, stopOf } from "../shared/stop.js";
import { readJson, writeJson } from "../shared/task.js";
import { closeInterrupted, flowRevision, roundPackage, roundsRoot, submitRound, writeRound, type Headless, type RoundResult } from "./index.js";
import { isUnrun, lineagePath, loadPlan, nextStep, planReport, reservation, timeLimit, type PlanState, type Step } from "./plan.js";
import { bindScales, changePackage, regradeTargets, repairRequest, type GradingHistory } from "./revision.js";
import { writeStage04Results } from "./service.js";

interface Run {
  config: TaskforgeConfig;
  task: string;
  version: number;
  headless: Headless;
  sessionId?: string;
  batch: string;
  /** Called by the watcher: the session hears of the outcome by a notice. */
  continuing: boolean;
}

const reportPath = (run: Run): string => evaluationPath(flowRevision(run.task, run.version));

const advancing = new Set<string>();

/** Another call moves this plan forward right now: ask again later. */
export class ValidationBusy extends Error {}

/** An initial run has no batch id. Subsequent calls come from the job watcher. */
export async function advanceValidation(config: TaskforgeConfig, task: string, version: number, headless: Headless, sessionId?: string, continuing?: string, options: { repair?: unknown; scales?: unknown } = {}): Promise<Obj> {
  if (advancing.has(task)) throw new ValidationBusy("validation already in progress");
  if (continuing === undefined) refuseStopped(task);
  advancing.add(task);
  const run: Run = { config, task, version, headless, sessionId, batch: continuing ?? randomUUID(), continuing: continuing !== undefined };
  try {
    closeInterrupted(config, task, version);
    if (!run.continuing) prepareRun(run, options);
    for (;;) {
      const state = loadPlan(task, version);
      const step = nextStep(state, run.batch, run.continuing);
      if (step.kind === "wait") return { waiting: true };
      const stop = stopOf(task);
      if (stop !== undefined && (step.kind !== "finish" || step.routing === "repair_execution")) return finish(run, state, "stopped", stop.reason);
      if (step.kind === "finish") return finish(run, state, step.routing, step.reason);
      if (step.kind !== "scale") return await start(run, state, step);
      writeJson(reportPath(run), planReport(state, "calibration_failed", step.reason));
      changePackage(config, task, state.pkg, state.lineage, state.rounds, { kind: "scale", reason: step.reason, next: step.next }, state.runtime);
    }
  } finally {
    advancing.delete(task);
  }
}

/**
 * Go on with the plan of the task's current package after a job whose round is
 * no longer part of it. Only a plan that still waits for something moves: its
 * report says "running", or a changed package has none yet because the host
 * stopped before the first job.
 */
export async function resumeValidation(config: TaskforgeConfig, task: string, headless: Headless, sessionId: string | undefined, batch: string): Promise<void> {
  const { frozen, revision } = roundPackage(task);
  const report = readJson<{ routing?: string }>(evaluationPath(join(task, revision)));
  const changed = (readJson<GradingHistory>(lineagePath(task, frozen.version))?.changes.length ?? 0) > 0;
  if (report === undefined ? !changed : report.routing !== "running") return;
  const last = loadPlan(task, frozen.version).rounds.at(-1)?.r.batch;
  await advanceValidation(config, task, frozen.version, headless, sessionId, last ?? batch);
}

/** What an explicit run or regrade settles before the plan takes its next step. */
function prepareRun({ config, task, version }: Run, options: { repair?: unknown; scales?: unknown }): void {
  const state = loadPlan(task, version);
  const { pkg, rounds, lineage, facts, plan, used } = state;
  checkRunContract(task, pkg.frozen.root, pkg.config);
  if (rounds.some(({ r }) => r.status === "running" || r.status === "grading")) throw new Error("validation already in progress");
  if (options.scales !== undefined) {
    if (rounds.length || lineage.scales) throw new Error("scale plan already locked");
    writeJson(lineagePath(task, version), { ...lineage, scales: bindScales(task, pkg, options.scales) });
  }
  if (options.repair === undefined) return;
  if (rounds.some(({ r }) => r.status === "claim")) throw new Error("impossibility claims require separate adjudication");
  const count = regradeTargets(rounds).size;
  if (!count) throw new Error("regrade requires settled submissions");
  if (used.trials + count > plan.max_trials || used.coreSeconds + count * Math.ceil(facts.cpus) * facts.verifierTimeout > plan.max_core_seconds) throw new Error("insufficient regrade budget");
  changePackage(config, task, pkg, lineage, rounds, repairRequest(options.repair), state.runtime);
}

const NEXT: Record<string, string> = {
  needs_review: "Hand off with taskforge_blind decide needs_review, then adjudicate independently.",
  calibration_failed: "Review the controls, then decide needs_review with validation_fault=true and revise the package through Stage06.",
  stopped: "The task was stopped by a person: nothing more starts. What ended is recorded; once its item is taken up again, run continues with what is missing.",
  budget_exhausted: "The budgets cover every version and are fixed at Stage01. Decide needs_review with validation_fault=true to revise the package through Stage06 if a cheaper one fits what is left; otherwise ask the user with taskforge_decide.",
  continue_blind: "Regrade complete. Run to resume missing solver slots.",
};
const REVIEW = "Rounds recorded. Review submissions, decide with taskforge_blind, and export taskforge_atif before publication.";

const named = (rounds: RoundResult[]): string => rounds.map((r) => `${r.mode === "oracle" ? "control" : "blind"} round ${r.round}`).join(", ");

/** What to do about the rounds that stopped a batch: each kind of failure has its own way on. */
function repairAdvice(state: PlanState): string {
  const rounds = state.rounds.map(({ r }) => r);
  const filled = (r: RoundResult): boolean => rounds.some((other) => other !== r && other.mode === r.mode && other.model === r.model && other.attempt === r.attempt && validSample(other));
  const open = rounds.filter((r) => (failedRun(r) || isUnrun(r)) && !filled(r));
  const unrun = open.filter(isUnrun);
  const platform = open.filter((r) => r.status === "platform_failure");
  const grader = open.filter((r) => failedRun(r) && r.status !== "platform_failure");
  return [
    ...open.filter((r) => r.reason).map((r) => `${named([r])}: ${r.reason}.`),
    ...(unrun.length ? [`The verifier did not run for ${named(unrun)}; the sealed submission waits. Repair the platform, then run again: another verifier grades it with the same tests, no new solver starts.`] : []),
    ...(grader.length ? [`The grader gave no valid score for ${named(grader)}. If the tests are defective, correct them and use action=regrade, which keeps every submission; run again would solve these slots afresh with the same tests.`] : []),
    ...(platform.length || !open.length ? ["Repair execution, then run again to fill only the missing slots."] : []),
    "If the package itself is at fault, decide needs_review with validation_fault=true and revise it through Stage06.",
  ].join(" ");
}

/** Nothing is in flight and nothing more starts by itself: record the rounds and the report, and say what comes next. */
function finish(run: Run, state: PlanState, routing: string, reason?: string): Obj {
  const { config, task, version, sessionId } = run;
  if (state.rounds.some(({ r }) => r.mode === "blind" && (validSample(r) || r.status === "claim"))) recordServiceResults(task, writeStage04Results(task, version));
  const report = planReport(state, routing, reason);
  const path = reportPath(run);
  writeJson(path, report);
  const evidence_id = fileSha256(path);
  const next = [...(reason ? [`${reason}.`] : []), routing === "repair_execution" ? repairAdvice(state) : NEXT[routing] ?? REVIEW].join(" ");
  if (run.continuing) addNotice(config, sessionId, task, `[taskforge] v${version} ${routing} (${String(report.completed)}/${String(report.required)}). See ${path}. evidence_id=${evidence_id}. ${next}`, `plan:${run.batch}:${evidence_id}`);
  return { ...report, evidence_id, next };
}

/** Submit a step's jobs. A refusal with nothing else in flight ends the batch in the report too, which would otherwise say "running" for good. */
async function start(run: Run, state: PlanState, step: Extract<Step, { kind: "replay" | "control" | "blind" }>): Promise<Obj> {
  const { config, task, version, sessionId, batch } = run;
  const started: Obj[] = [];
  try {
    if (step.kind === "replay") {
      writeJson(reportPath(run), planReport(state, "running"));
      return await regrade(config, task, version, step.round.mode, step.round.round, sessionId,
        // After repaired tests only the verifiers run again; a verifier that did not run is part of the plan as it goes on.
        step.round.previous_result_sha256 === undefined || batch.startsWith("regrade-") ? batch : `regrade-${batch}`, step.cost);
    }
    if (step.kind === "control" && step.control === "case") {
      const round = stageCase(run, state, step.attempt);
      writeJson(reportPath(run), planReport(loadPlan(task, version), "running"));
      return await regrade(config, task, version, "oracle", round, sessionId, batch);
    }
    const mode = step.kind === "control" ? "oracle" : "blind";
    const kind = step.kind === "control" ? step.control : "blind";
    const first = state.rounds.filter(({ r }) => r.mode === mode).length + 1;
    const { solver_harness: harness, effort } = state.runtime;
    for (const { model, attempt } of step.kind === "control" ? [{ model: "", attempt: step.attempt }] : step.slots) {
      started.push(await submitRound(config, { task, version, mode, sessionId }, state.pkg.frozen, run.headless, { harness, model, effort: effort ?? undefined }, batch, first + started.length,
        { attempt, control: step.kind === "control" ? step.control : undefined, task_config_sha256: state.pkg.configSha256, core_seconds_reserved: reservation(state, kind), timeout_sec: timeLimit(state, kind) }));
    }
  } catch (error) {
    const left = loadPlan(task, version);
    if (left.rounds.some(({ r }) => r.status === "running" || r.status === "grading")) {
      // The rounds that did start settle, and the plan then asks for the missing ones again.
      writeJson(reportPath(run), planReport(left, "running"));
      if (run.continuing || started.length) return { started: true, batch, rounds: started, refused: String(error), next: "End this turn. Tack advances the plan and sends one terminal notice." };
    }
    const outcome = finish(run, left, "repair_execution", `a job was not accepted: ${error instanceof Error ? error.message : String(error)}`);
    if (run.continuing) return outcome;
    throw error;
  }
  writeJson(reportPath(run), planReport(loadPlan(task, version), "running"));
  return { started: true, batch, rounds: started, mode: state.plan.mode, next: "End this turn. Tack advances the plan and sends one terminal notice." };
}

/** A private verifier case needs no solver: its answer is staged as a finished submission. Returns its round number. */
function stageCase({ task, version, batch }: Run, state: PlanState, attempt: number): number {
  const { cases, controls, pkg, rounds } = state;
  const { answer, ...bounds } = cases[attempt - 1 - (controls.length - cases.length)]!;
  const index = rounds.filter(({ r }) => r.mode === "oracle").length + 1;
  const root = roundsRoot(task, version, "oracle");
  const dir = join(root, `round-${String(index).padStart(2, "0")}`);
  mkdirSync(root, { recursive: true });
  mkdirSync(dir);
  const artifacts = join(dir, "artifacts");
  const outputs = join(artifacts, "outputs");
  if (pkg.frozen.task_toml.submission_format === "terminal-v1") {
    mkdirSync(outputs, { recursive: true });
    for (const [name, content] of Object.entries(terminalFiles(answer))) writeFileSync(join(outputs, name), content, { flag: "wx" });
  } else writeJson(join(outputs, "submission.json"), answer);
  writeRound(dir, {
    id: randomUUID(), round: index, mode: "oracle", version, batch, attempt, control: "case", verifier_case: bounds,
    status: "pending_verifier", submitted: true, termination: "finished", elapsed_sec: 0, exit_code: 0,
    task_config_sha256: pkg.configSha256, package_digest: pkg.frozen.digest, core_seconds_reserved: reservation(state, "case"),
    submission_sha256: canonicalSha256(listing(artifacts)),
  });
  return index;
}
