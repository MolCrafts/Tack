/**
 * A validation plan read from its round records, and what it does next. Only
 * the records are authoritative; nothing here submits, grades or writes. The
 * effects are in pipeline.ts.
 */
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { route } from "../flow/blind.js";
import { fileSha256, listing } from "../flow/files.js";
import type { Obj } from "../flow/stage-inputs.js";
import { isObject } from "../flow/stage-inputs.js";
import { failedRun, passed, validSample, verifierCases, type ValidationPlan, type VerifierCase } from "../flow/validation.js";
import { readJson } from "../shared/task.js";
import { packageFacts, reportedRound, roundDirs, roundPackage, roundResult, serviceDir, type Control, type PackageFacts, type RoundPackage, type RoundResult } from "./index.js";
import type { GradingHistory, Scale } from "./revision.js";
import { RECEIPT_FILE, serviceSession } from "./service.js";

export interface Runtime {
  solver_harness: string;
  models: string[];
  effort?: string;
  config_sha256: string;
}

export interface Slot { model: string; attempt: number }
interface Settled { r: RoundResult; dir: string }

export interface PlanState {
  pkg: RoundPackage;
  plan: ValidationPlan;
  runtime: Runtime;
  session: string;
  facts: PackageFacts;
  controls: Control[];
  cases: VerifierCase[];
  slots: Slot[];
  /** This version's rounds, controls first, each kind in order. */
  rounds: Settled[];
  /** Budget used over every version, archived gradings included. */
  used: { trials: number; blind: number; coreSeconds: number };
  lineage: GradingHistory;
}

export type Step =
  | { kind: "wait" }
  | { kind: "finish"; routing: string; reason?: string }
  | { kind: "scale"; reason: string; next: Scale }
  /** `cost`: the core seconds of a verifier that is started again because the last one did not run. */
  | { kind: "replay"; round: RoundResult; cost?: number }
  | { kind: "control"; control: Control; attempt: number }
  | { kind: "blind"; slots: Slot[] };

/** Its verifier did not run: the sealed submission waits for another one. */
export const isUnrun = (r: RoundResult): boolean => r.status === "pending_verifier" && r.verifier_unrun === true;
/** The batch cannot go on by itself from this round. */
const isBlocked = (r: RoundResult): boolean => failedRun(r) || isUnrun(r);
const isActive = ({ r }: Settled): boolean => r.status === "running" || r.status === "grading";
const isRegrade = (batch?: string): boolean => batch?.startsWith("regrade-") === true;
const versionsOf = (root: string): string[] => readdirSync(root).filter((name) => /^v[1-9]\d*$/.test(name));

export function lineagePath(task: string, version: number): string {
  return join(serviceDir(task, version), "..", "lineage.json");
}

function boundRuntime(task: string, pkg: RoundPackage): { session: string; runtime: Runtime } {
  const { frozen, configSha256 } = pkg;
  const root = serviceDir(task, frozen.version);
  const session = serviceSession(task, frozen.version, frozen.digest);
  const receipt = readJson<{ session_id: string; task_config_sha256: string; source_receipt_sha256: string }>(join(root, "session-ready.json"));
  const runtime = readJson<{ runtime: Runtime }>(join(root, RECEIPT_FILE))?.runtime;
  if (!session || receipt?.session_id !== session || receipt.task_config_sha256 !== configSha256 || receipt.source_receipt_sha256 !== fileSha256(join(root, RECEIPT_FILE)) || runtime?.config_sha256 !== configSha256) {
    throw new Error("ready the service for this package first, then bind the receipt with taskforge_blind action=service-ready");
  }
  return { session, runtime };
}

function boundRounds(task: string, version: number, pkg: RoundPackage): Settled[] {
  return (["oracle", "blind"] as const).flatMap((mode) => roundDirs(task, version, mode)).map((dir) => {
    const r = roundResult(dir);
    if (!r || r.core_seconds_reserved === undefined || r.task_config_sha256 !== pkg.configSha256 || (r.version === pkg.frozen.version && r.package_digest !== pkg.frozen.digest)) {
      throw new Error(`unbound round at ${dir}; check the validation evidence`);
    }
    return { r, dir };
  });
}

export function loadPlan(task: string, version: number): PlanState {
  const pkg = roundPackage(task, version);
  const plan = pkg.protocol.plan!;
  const { frozen } = pkg;
  const { session, runtime } = boundRuntime(task, pkg);
  if (version > plan.max_versions) throw new Error("validation max_versions exhausted");
  const facts = packageFacts(frozen);
  const file = join(frozen.root, "solution", "verifier-cases.json");
  const cases = existsSync(file) ? verifierCases(readJson(file), frozen.task_toml.submission_format) : [];
  if (cases.length && !facts.artifacts.some((item) => item.destination === "outputs")) throw new Error("verifier cases require an outputs artifact");
  const revisions = dirname(dirname(frozen.root));
  const history = versionsOf(revisions).map((name) => ({
    rounds: boundRounds(task, Number(name.slice(1)), pkg),
    archived: readJson<GradingHistory>(lineagePath(task, Number(name.slice(1)))),
  }));
  const all = history.flatMap((item) => item.rounds);
  const total = (of: (archived: GradingHistory) => number) => history.reduce((sum, { archived }) => sum + (archived ? of(archived) : 0), 0);
  const used = {
    // A verifier started again is a trial of its own; its core seconds are on its round.
    trials: all.reduce((sum, { r }) => sum + 1 + (r.verifier_retries ?? 0), 0) + total((h) => h.archived_trials),
    blind: all.filter(({ r }) => r.mode === "blind").length,
    coreSeconds: all.reduce((sum, { r }) => sum + r.core_seconds_reserved!, 0) + total((h) => h.archived_core_seconds),
  };
  if (!Number.isSafeInteger(used.trials) || !Number.isSafeInteger(used.coreSeconds)) throw new Error("the validation budget records are damaged");
  const { models } = runtime;
  return {
    pkg, plan, runtime, session, facts, cases, used,
    controls: [...(plan.repeats ? ["null", "baseline", ...Array<Control>(plan.repeats).fill("reference")] as Control[] : []), ...cases.map((): Control => "case")],
    slots: Array.from({ length: pkg.rounds }, (_, i) => ({ model: models[i % models.length]!, attempt: Math.floor(i / models.length) + 1 })),
    rounds: all.filter(({ r }) => r.version === version),
    lineage: readJson<GradingHistory>(lineagePath(task, version)) ?? { archived_trials: 0, archived_core_seconds: 0, position: 0, changes: [] },
  };
}

/** The time limit of one run: the tighter of the package's, the plan's and the agent's. */
export function timeLimit({ plan, facts, pkg }: PlanState, kind: Control | "blind"): number {
  const limits = { case: 0, null: 10, baseline: plan.baseline_timeout_sec, reference: plan.reference_timeout_sec, blind: facts.agentTimeout };
  const { submission_format: format, calibration } = pkg.frozen.task_toml;
  const own = format === "terminal-v1" && (kind === "baseline" || kind === "reference") ? (calibration as Record<string, number>)[`${kind}_timeout_sec`]! : Infinity;
  return Math.min(limits[kind], own, facts.agentTimeout);
}

/** The core seconds one run reserves: its own and its verifier's time limits, times the CPUs. */
export function reservation(state: PlanState, kind: Control | "blind"): number {
  return Math.ceil(state.facts.cpus) * (timeLimit(state, kind) + state.facts.verifierTimeout);
}

function controlFailure(r: RoundResult, dir: string): string | undefined {
  if (r.submission_error !== undefined) return `control output refused: ${r.submission_error}`;
  if (r.termination !== "finished" || r.exit_code !== 0) return "control failed or timed out";
  if (r.control === "case") {
    const c = r.verifier_case;
    return c && r.reward! >= c.min_score && r.reward! <= c.max_score ? undefined : `verifier case failed: ${c?.name}`;
  }
  if (r.control === "null") return r.reward === 0 ? undefined : "empty submission earned credit";
  const artifacts = join(dir, "artifacts");
  if (!existsSync(artifacts) || !listing(artifacts).some((file) => file.size > 0)) return "control produced no answer";
  if (r.control === "baseline" && r.reward! > 0.4) return "baseline exceeded 0.4";
  if (r.control === "reference" && r.reward! < 0.8) return "reference below 0.8";
  return undefined;
}

/** Why the controls fail this package, once one of them does. */
function calibrationFailure({ controls }: PlanState, probes: Settled[]): string | undefined {
  if (probes.some(({ r }) => r.budget_exceeded)) return "control exceeded CPU or memory budget";
  for (const [i, { r, dir }] of probes.filter(({ r: item }) => validSample(item)).entries()) {
    if (controls[i] !== r.control) throw new Error("control order changed");
    const reason = controlFailure(r, dir);
    if (reason) return reason;
  }
  return undefined;
}

const blindRounds = (state: PlanState): RoundResult[] => state.rounds.filter(({ r }) => r.mode === "blind").map(({ r }) => r);

/** The verdict the settled rounds already give, or undefined while the plan has more to run. */
function verdict(state: PlanState, batch: string, reason: string | undefined): string | undefined {
  const blind = blindRounds(state);
  if (blind.some((r) => r.status === "claim")) return "needs_review";
  if (reason) return "calibration_failed";
  if (state.rounds.some(({ r }) => r.batch === batch && isBlocked(r))) return "repair_execution";
  const samples = blind.filter(validSample);
  const latest = samples.at(-1);
  if (!latest) return undefined;
  const { protocol } = state.pkg;
  const routing = route(passed(latest, latest.reward, protocol.analysis_threshold), samples.length, protocol);
  return routing === "continue_blind" ? undefined : routing;
}

/** Whether what the plan still has to run fits its budgets. Calibration may stop at any score, so it answers for one blind round at a time. */
function affordable(state: PlanState, graded: number, missing: number): boolean {
  const { plan, controls, used } = state;
  const blind = plan.mode === "evaluation" ? missing : Math.min(missing, 1);
  const left = controls.slice(graded);
  const cost = left.reduce((sum, kind) => sum + reservation(state, kind), blind * reservation(state, "blind"));
  return used.trials + left.length + blind <= plan.max_trials && used.blind + blind <= plan.max_blind_trials &&
    Number.isSafeInteger(cost) && used.coreSeconds + cost <= plan.max_core_seconds;
}

/** The next verifier of a round that waits for one, if the budget still holds a verifier that has to run twice. */
function replayStep({ facts, plan, used }: PlanState, round: RoundResult): Step {
  if (!isUnrun(round)) return { kind: "replay", round };
  const cost = Math.ceil(facts.cpus) * facts.verifierTimeout;
  return used.trials + 1 <= plan.max_trials && used.coreSeconds + cost <= plan.max_core_seconds
    ? { kind: "replay", round, cost }
    : { kind: "finish", routing: "budget_exhausted", reason: "no trial or core seconds are left to run a verifier again" };
}

/** `batch` names the rounds started together; `continuing` says the watcher asks, after one of them settled. */
export function nextStep(state: PlanState, batch: string, continuing: boolean): Step {
  const { rounds, lineage, controls, plan, pkg } = state;
  const probes = rounds.filter(({ r }) => r.mode === "oracle");
  const blind = blindRounds(state);
  const active = rounds.filter(isActive);
  const regrading = continuing && isRegrade(batch);
  const reason = calibrationFailure(state, probes);
  const routing = verdict(state, batch, reason);
  const faulty = rounds.some(({ r }) => r.batch === batch && isBlocked(r));

  const larger = lineage.scales?.[lineage.position + 1];
  if (reason && larger && !active.length && !blind.length && !faulty && !regrading) return { kind: "scale", reason, next: larger };

  const replay = rounds.find(({ r }) => r.status === "pending_verifier")?.r;
  if (replay && !continuing && rounds.some(({ r }) => r.status === "grading_failed" && r.previous_result_sha256)) {
    throw new Error("a regrade failed; repair tests and regrade before resuming");
  }
  if (replay && !routing) return active.length ? { kind: "wait" } : replayStep(state, replay);
  if ((routing || regrading) && !active.length) return { kind: "finish", routing: routing ?? "continue_blind", reason };
  if (routing || active.some(({ r }) => r.mode === "oracle")) return { kind: "wait" };

  const graded = probes.filter(({ r }) => validSample(r)).length;
  const missing = state.slots.filter((slot) => !blind.some((r) => r.model === slot.model && r.attempt === slot.attempt && (validSample(r) || ["running", "grading", "pending_verifier"].includes(r.status))));
  if (!affordable(state, graded, missing.length)) {
    return active.length ? { kind: "wait" } : { kind: "finish", routing: "budget_exhausted", reason: "insufficient validation trial or core-second budget" };
  }
  const control = controls[graded];
  if (control) return { kind: "control", control, attempt: graded + 1 };
  // A claim closes the revision, so inverse design never has two solvers at once.
  const inverse = isObject(pkg.config.execution) && pkg.config.execution.question_type === "inverse-synthesis";
  const slots = missing.slice(0, Math.max(0, (!inverse && plan.mode === "evaluation" ? plan.concurrency : 1) - active.length));
  return slots.length ? { kind: "blind", slots } : { kind: "wait" };
}

export function modelMetrics(model: string, rounds: RoundResult[], required: number) {
  const runs = rounds.filter((r) => r.model === model);
  const scored = runs.filter(validSample);
  const n = scored.length;
  const successes = scored.filter((r) => passed(r, r.reward)).length;
  const pass_at_k: Record<string, number> = {};
  // 1 - C(n - successes, k) / C(n, k), without factorials or replacement.
  let miss = 1;
  if (n === required) for (let k = 1; k <= n; k++) {
    miss *= Math.max(0, n - successes - k + 1) / (n - k + 1);
    pass_at_k[k] = 1 - miss;
  }
  return {
    model, required, completed: n, passed: successes, failed: n - successes,
    timeouts: scored.filter((r) => r.termination === "time_limit").length,
    platform_failures: runs.filter(failedRun).length,
    pass_rate: n ? successes / n : null, pass_at_k,
    mean_score: n ? scored.reduce((sum, r) => sum + r.reward!, 0) / n : null,
    mean_agent_sec: n ? scored.reduce((sum, r) => sum + r.elapsed_sec!, 0) / n : null,
  };
}

/** evaluation.json: the plan's state as reviewers, Stage06 and the delivery read it. */
export function planReport(state: PlanState, routing: string, reason?: string): Obj {
  const { pkg, plan, facts, lineage, slots, runtime } = state;
  const blind = blindRounds(state);
  return {
    schema_version: 1, mode: plan.mode, package_sha256: pkg.frozen.digest, task_config_sha256: pkg.configSha256, service_session_id: state.session,
    image: facts.image, cpus: facts.cpus, memory_mb: facts.memoryMb, verifier_timeout_sec: facts.verifierTimeout,
    dockerfile_sha256: plan.repeats ? fileSha256(join(pkg.frozen.root, "build", "Dockerfile")) : undefined,
    scale: lineage.scales?.[lineage.position]?.scale, revisions: lineage.changes,
    routing, reason, required: slots.length, completed: blind.filter(validSample).length, core_seconds_reserved: state.used.coreSeconds,
    controls: state.rounds.filter(({ r }) => r.mode === "oracle").map(({ r }) => reportedRound(r)),
    models: runtime.models.map((model) => modelMetrics(model, blind, slots.filter((slot) => slot.model === model).length)),
    attempts: blind.map(reportedRound),
  };
}
