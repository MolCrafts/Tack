import { join } from "node:path";
import { FlowError } from "./files.js";
import { isObject, type Obj } from "./stage-inputs.js";

/** The score a blind answer must exceed to count as solved, unless the task sets its own. */
export const ANALYSIS_THRESHOLD = 0.6;

/**
 * What counts as full marks. Graders add weights in floating point, where
 * 0.7 + 0.2 + 0.1 is just below 1.
 */
export const FULL_MARKS = 0.999;

/** What a terminal-v1 submission may hold; the guest (solve/index.ts) and the private verifier cases check the same limits. */
export const TERMINAL = { python: "3.13", files: 32, bytes: 1024 * 1024, name: "[A-Za-z0-9][A-Za-z0-9_.-]{0,119}" } as const;

/** The validation report of a revision directory (artifacts/<question_id>/vN). */
export const evaluationPath = (revisionDir: string): string => join(revisionDir, "trace", "validation", "evaluation.json");

/** A graded sample. Older records keep a refused grade as a score of -1. */
export const validSample = (run: { status?: unknown; reward?: unknown }): boolean => run.status === "scored" && run.reward !== -1;

/** A round that ended without a sample because the platform or the grader failed. */
export const failedRun = (run: { status?: unknown; reward?: unknown }): boolean =>
  run.status === "platform_failure" || run.status === "grading_failed" || (run.reward === -1 && run.status !== "claim");

/** Every key of a request's or a stored config's validation object. A misspelled limit must not fall back to its default. */
const PLAN_KEYS = new Set([
  "mode", "workflow", "analysis_threshold", "hint_enabled", "models", "max_blind_rounds", "attempts_per_model", "concurrency",
  "baseline_timeout_sec", "reference_timeout_sec", "max_trials", "max_blind_trials", "max_core_seconds", "max_versions", "repeats",
  "max_reviews", "max_author_reviews", // retired: still read from older requests, without effect
]);

/** Stored in question-config.json, so restarting or changing host defaults cannot resize an evaluation. */
export function validationPlan(raw: unknown, execution: unknown) {
  if (!isObject(raw)) throw new FlowError("validation must be an object");
  const unknown = Object.keys(raw).filter((key) => !PLAN_KEYS.has(key));
  if (unknown.length) throw new FlowError(`validation has unknown keys: ${unknown.join(", ")}`);
  const mode = raw.mode ?? "calibration";
  if (mode !== "calibration" && mode !== "evaluation") throw new FlowError("validation.mode must be calibration or evaluation");
  const evaluation = mode === "evaluation";
  if (evaluation && execution === "author-only") throw new FlowError("evaluation requires validation");
  if (evaluation && "max_blind_rounds" in raw) throw new FlowError("evaluation uses attempts_per_model instead of max_blind_rounds");
  if (!evaluation && ("attempts_per_model" in raw || "concurrency" in raw)) throw new FlowError("attempts_per_model and concurrency require evaluation");
  const models = raw.models ?? [];
  if (!Array.isArray(models) || !models.every((m): m is string => typeof m === "string" && m !== "" && m === m.trim()) ||
      new Set(models).size !== models.length || (evaluation && !models.length)) {
    throw new FlowError("validation.models requires distinct, non-empty model names; evaluation requires at least one");
  }
  const limit = (key: string, fallback: number, max = Number.MAX_SAFE_INTEGER) => {
    const n = key in raw ? raw[key] : fallback;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max) throw new FlowError(`validation.${key} must be an integer from 1 to ${max}`);
    return n;
  };
  const protocol = evaluation
    ? { mode: "evaluation" as const, attempts_per_model: limit("attempts_per_model", 1), concurrency: limit("concurrency", 2, 16) }
    : { mode: "calibration" as const, max_blind_rounds: limit("max_blind_rounds", 3) };
  const count = requiredSamples({ ...protocol, models });
  const limits = {
    baseline_timeout_sec: limit("baseline_timeout_sec", 60),
    reference_timeout_sec: limit("reference_timeout_sec", 180),
    max_trials: limit("max_trials", 30), max_blind_trials: limit("max_blind_trials", 8),
    max_core_seconds: limit("max_core_seconds", 36000), max_versions: limit("max_versions", 3),
    // Imported problems need not contain private reference solutions.
    repeats: execution === "author-and-validate" || "repeats" in raw ? limit("repeats", 3, 200) : undefined,
  };
  const controls = limits.repeats === undefined ? 0 : limits.repeats + 2;
  if (models.length > count || count > 200 || count > limits.max_blind_trials || count + controls > limits.max_trials) {
    throw new FlowError("validation model/attempt count exceeds the round or trial budget (maximum 200 blind trials)");
  }
  return { ...protocol, ...limits, models };
}

/** How many blind samples a plan asks for. */
export function requiredSamples(plan: { models: string[] } & ({ mode: "evaluation"; attempts_per_model: number } | { mode: "calibration"; max_blind_rounds: number })): number {
  return plan.mode === "evaluation" ? plan.models.length * plan.attempts_per_model : plan.max_blind_rounds;
}

export type ValidationPlan = ReturnType<typeof validationPlan>;

export function configuredPlan(config: Obj): ValidationPlan | undefined {
  // Tasks already in progress before plans were introduced keep their original manual service.
  if (!isObject(config.validation) || config.validation.mode === undefined) return undefined;
  return validationPlan(config.validation, (config.execution as Obj).mode);
}

/** Scored timeouts still occupy a sample slot. Only a finished submission can pass. */
export function completedSubmission(run: { submitted?: unknown; termination?: unknown }): boolean {
  return run.submitted === true && run.termination === "finished";
}

export function passed(run: { submitted?: unknown; termination?: unknown }, score: number | undefined, threshold?: number): boolean {
  return completedSubmission(run) && score !== undefined && (threshold === undefined ? score >= FULL_MARKS : score > threshold);
}

/** Apply the same acceptance requirements on initial decision, review resolution and publication. */
export function requireQualityReview(review: unknown, report: Obj, evidenceId: string): void {
  if (!isObject(review) || review.evidence_id !== evidenceId) throw new FlowError("quality_review requires the current evaluation evidence_id");
  for (const field of ["reviewer", "science", "feasibility", "difficulty", "analysis"]) {
    const value = review[field];
    if (typeof value !== "string" || !value.trim()) throw new FlowError(`quality_review requires ${field}`);
  }
  if (!Array.isArray(report.attempts) || !report.attempts.some((r: unknown) =>
    isObject(r) && validSample(r) && typeof r.reward === "number" && completedSubmission(r))) {
    throw new FlowError("acceptance requires a finished blind submission");
  }
}

export interface VerifierCase { name: string; answer: Obj; min_score: number; max_score: number }

export function verifierCases(value: unknown, format?: unknown): VerifierCase[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 8) throw new FlowError("expected 2 to 8 verifier cases");
  const names = new Set<string>();
  for (const item of value as unknown[]) {
    if (!isObject(item) || Object.keys(item).length !== 4 || typeof item.name !== "string" || !item.name.trim() || names.has(item.name) ||
        !isObject(item.answer) || !Object.keys(item.answer).length || Buffer.byteLength(JSON.stringify(item.answer)) > TERMINAL.bytes ||
        typeof item.min_score !== "number" || typeof item.max_score !== "number" ||
        !(0 <= item.min_score && item.min_score <= item.max_score && item.max_score <= 1)) throw new FlowError("invalid verifier case");
    if (format === "terminal-v1") terminalFiles(item.answer);
    names.add(item.name);
  }
  const cases = value as VerifierCase[];
  if (!cases.some((c) => c.min_score >= 0.8) || !cases.some((c) => c.max_score === 0)) throw new FlowError("include a positive and a negative verifier case");
  return cases;
}

const TERMINAL_NAME = new RegExp(`^${TERMINAL.name}$`);

/** Only terminal-v1 interprets answer.files as paths. Other tasks keep JSON answers. */
export function terminalFiles(answer: Obj): Record<string, string> {
  const files = answer.files;
  if (Object.keys(answer).length !== 1 || !isObject(files) || Object.keys(files).length > TERMINAL.files ||
      new Set(Object.keys(files).map((name) => name.toLowerCase())).size !== Object.keys(files).length ||
      !Object.values(files).some(Boolean) || Buffer.byteLength(JSON.stringify(answer)) > TERMINAL.bytes ||
      Object.entries(files).some(([name, text]) => !TERMINAL_NAME.test(name) || typeof text !== "string")) {
    throw new FlowError("terminal-v1 requires answer.files with 1–32 simple UTF-8 filenames, up to 1 MiB");
  }
  return files as Record<string, string>;
}
