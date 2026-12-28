/**
 * Stage04 — isolated, time-limited blind solving (taskforge_blind), deterministic layer.
 *
 * `prepare` binds the published package and the protocol and writes the
 * agent context; `service-ready` records the execution service's readiness
 * receipt; `record` stores one attempt's result (a completed scientific round,
 * or a platform failure that uses no round); `decide` records the routing
 * signal for the latest completed round; `resolve-review` archives a
 * needs_review decision and resumes the routing. Every record is bound to the
 * package digest, the task-config digest and the service session. The program
 * starts no model and grades nothing; the execution service does (in Tack,
 * molab-run solver and verifier jobs). Behaviour: docs/specs/question-flow/04-blind.md.
 */
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { CLAIM, collectArgument } from "./claims.js";
import { FlowError, fileSha256, listing, writeAtomic } from "./files.js";
import { Real, canonicalSha256, fileText } from "./json.js";
import { readToml } from "./author.js";
import { publishedDigest, stagePackageDigest } from "./digest.js";
import { isObject, readyTask, type Obj } from "./stage-inputs.js";
import { ANALYSIS_THRESHOLD, configuredPlan, evaluationPath, passed as passesScore, requireQualityReview, requiredSamples, type ValidationPlan } from "./validation.js";
import { guidanceRoot } from "../shared/guidance.js";

const fail = (message: string): never => {
  throw new FlowError(message);
};
const ACTIONS = ["needs_analysis", "blind_resisted", "continue_blind", "evaluation_complete", "needs_review"];
const NEXT_STAGE: Record<string, string> = { evaluation_complete: "post-validation-review", needs_analysis: "stage06-experience", blind_resisted: "post-validation-review", continue_blind: "stage04-blind", needs_review: "agent-review" };
/** Reports that end a plan without a verdict: a package at fault leaves them only through Stage06. */
const FAULT_ROUTES: unknown[] = ["calibration_failed", "repair_execution", "budget_exhausted"];
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const INSTRUCTION = "Read the Stage 04 Skill, then start and probe the configured execution service. Submit a readiness receipt before any solve attempt. At each actual run start, arm and verify a durable origin-session completion alarm using the Stage04 alarm contract. On wake, verify, report, and continue within existing authorization. Run blind attempts without hints, record each service result, review the actual submission and diagnostics, then submit one Agent decision signal.";

export interface Protocol {
  plan?: ValidationPlan;
  workflow: string;
  analysis_threshold: number;
  hint_enabled: false;
  max_blind_rounds: number;
}

function protocolOf(config: Obj): Protocol {
  const validation = config.validation ?? {};
  if (!isObject(validation)) fail("validation must be an object");
  const v = validation as Obj;
  if ((v.workflow ?? "research-loop-v2") !== "research-loop-v2") fail("validation.workflow must be research-loop-v2");
  const threshold = v.analysis_threshold ?? ANALYSIS_THRESHOLD;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) fail("validation.analysis_threshold must be finite and within [0,1]");
  if ((v.hint_enabled ?? false) !== false) fail("research-loop-v2 requires hint_enabled=false");
  const plan = configuredPlan(config);
  const rounds = plan ? requiredSamples(plan) : v.max_blind_rounds ?? 3;
  if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 1) fail("validation.max_blind_rounds must be a positive integer");
  return { plan, workflow: "research-loop-v2", analysis_threshold: threshold as number, hint_enabled: false, max_blind_rounds: rounds as number };
}

function protocolJson(protocol: Protocol): Obj {
  return { ...protocol, analysis_threshold: new Real(protocol.analysis_threshold) };
}

/** The routing of research-loop-v2 for the latest completed round. */
export function route(passedCandidate: boolean, round: number, protocol: Protocol): string {
  if (protocol.plan?.mode === "evaluation") return round >= protocol.max_blind_rounds ? "evaluation_complete" : "continue_blind";
  if (passedCandidate) return "needs_analysis";
  return round >= protocol.max_blind_rounds ? "blind_resisted" : "continue_blind";
}

export interface BlindTask {
  task: string;
  manifest: Obj;
  config: Obj;
  questionType: string;
  questionId: string;
  packageRoot: string;
  packageSha256: string;
  revision: string;
  configSha256: string;
  protocol: Protocol;
  timeout: number;
}

/** Stage04 preconditions: the published package unchanged since publication, a bound skillbank, the protocol. */
export function blindTask(taskDir: string): BlindTask {
  const task = resolve(taskDir);
  if (!existsSync(task) || lstatSync(taskDir).isSymbolicLink() || !statSync(task).isDirectory()) fail(`task directory is missing or invalid: ${task}`);
  const manifestPath = join(task, "inputs", "input-manifest.json");
  let manifestValue: unknown;
  try {
    manifestValue = existsSync(manifestPath) && lstatSync(manifestPath).isFile() ? JSON.parse(readFileSync(manifestPath, "utf8")) : undefined;
  } catch {
    manifestValue = undefined;
  }
  if (!isObject(manifestValue) || manifestValue.status !== "ready") fail("Stage 03 package must be published with status=ready");
  const ready = readyTask(task);
  const record = ready.manifest.current_package ?? ready.manifest.initial_package;
  if (!isObject(record) || typeof record.root !== "string") fail("Stage 03 package must be published with status=ready");
  const packageRoot = join(task, (record as Obj).root as string);
  if (!existsSync(packageRoot) || lstatSync(packageRoot).isSymbolicLink() || !statSync(packageRoot).isDirectory()) fail(`current question package is missing: ${packageRoot}`);
  const packageSha256 = publishedDigest(packageRoot, (record as Obj).sha256);
  if (packageSha256 !== (record as Obj).sha256) fail("current question package changed after publication");
  const protocol = protocolOf(ready.config);
  const toml = readToml(join(packageRoot, "task.toml"));
  const agent = toml.agent;
  const timeout = isObject(agent) ? agent.timeout_sec : undefined;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1) fail("package agent timeout must be a positive integer");
  const researcher = ready.config.researcher;
  if (isObject(researcher) && researcher.timeout_sec !== undefined && researcher.timeout_sec !== timeout) fail("researcher timeout contradicts the package agent timeout");
  return {
    ...ready,
    packageRoot,
    packageSha256,
    revision: dirname(relative(task, packageRoot)),
    configSha256: canonicalSha256(ready.config),
    protocol,
    timeout: timeout as number,
  };
}

const paths = (t: BlindTask) => {
  const validation = join(t.task, t.revision, "trace", "validation");
  return {
    validation,
    report: evaluationPath(join(t.task, t.revision)),
    receipt: join(validation, "service", "session-ready.json"),
    blind: join(validation, "blind"),
    index: join(validation, "blind", "index.json"),
    decision: join(validation, "decision.json"),
    changelog: join(t.task, t.revision, "changelog", "validation-blind.json"),
    reviews: join(validation, "reviews"),
  };
};

function rel(t: BlindTask, path: string): string {
  return relative(t.task, path);
}

function now(): string {
  return new Date().toISOString().replace("Z", "000+00:00");
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function regularFile(path: string, what: string): void {
  if (!existsSync(path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) fail(`${what} must be an existing regular file: ${path}`);
}

function readArgument(path: string): Obj {
  const value = readJson(path);
  if (!isObject(value)) fail(`${path} must contain a JSON object`);
  return value as Obj;
}

function protocolInstruction(protocol: Protocol): string {
  if (!protocol.plan) return INSTRUCTION;
  return "Use taskforge_solve ready, bind its receipt via service-ready, then run once. Wait for the Tack notice. The service records rounds automatically. Review evidence and decide. " +
    (protocol.plan.mode === "evaluation" ? "Fixed sample evaluation: decide evaluation_complete only after the full matrix, irrespective of scores." : "Stop at the first score strictly above threshold, or after all rounds.");
}

/** Stage04 prepare. */
export function blindPrepare(taskDir: string): Obj {
  const t = blindTask(taskDir);
  const contracts = join(guidanceRoot(), "contracts");
  const skillRoot = join(guidanceRoot(), "taskforge_blind", "skill");
  const skillDigest = stagePackageDigest(skillRoot);
  const p = paths(t);
  const execution = t.config.execution as Obj;
  const context = {
    schema_version: 1,
    stage: "blind",
    generic_references: {
      scientific_quality: join(contracts, "scientific-question-quality.md"),
      external_resources: join(contracts, "external-resources.md"),
      interview: join(contracts, "research-interview.md"),
      review: join(contracts, "review-dialogue.md"),
    },
    task_id: t.config.task_id ?? t.manifest.task_id ?? null,
    question_id: t.questionId,
    question_type: t.questionType,
    profile: execution.profile ?? "default",
    question_skill: { root: "skillbank" },
    package: rel(t, t.packageRoot),
    package_sha256: t.packageSha256,
    stage_skill: { root: skillRoot, digest: skillDigest },
    protocol: protocolJson(t.protocol),
    timeout_sec: t.timeout,
    service_receipt: rel(t, p.receipt),
    round_trace_root: rel(t, p.blind),
    instruction: protocolInstruction(t.protocol),
  };
  const contextPath = join(t.task, "inputs", "blind", "agent-context.json");
  writeAtomic(contextPath, fileText(context));
  return {
    context: contextPath,
    next: "Agent starts the service, then calls service-ready",
    package_sha256: t.packageSha256,
    prepared: true,
    protocol: protocolJson(t.protocol),
    stage_skill_digest: skillDigest,
    stage_skill_root: skillRoot,
    task_dir: t.task,
  };
}

interface Round {
  round: number;
  result: string;
  score: number;
  passed_candidate: boolean;
  submission_status?: string;
}

function completedRounds(t: BlindTask): Round[] {
  const index = paths(t).index;
  if (!existsSync(index)) return [];
  const value = readJson(index) as Obj;
  return (value.rounds as Round[]) ?? [];
}

/** Stage04 service-ready. */
export function blindServiceReady(taskDir: string, receiptPath: string): Obj {
  const t = blindTask(taskDir);
  const receipt = readArgument(receiptPath);
  if (receipt.ready !== true) fail("service readiness receipt must declare ready=true");
  if (typeof receipt.session_id !== "string" || receipt.session_id.trim() === "") fail("service readiness receipt has no session_id");
  if (receipt.package_sha256 !== t.packageSha256) fail("service readiness receipt is not bound to the current package");
  const p = paths(t);
  if (completedRounds(t).length > 0 && existsSync(p.receipt) && (readJson(p.receipt) as Obj).session_id !== receipt.session_id) fail("completed evidence locks the service session for this package revision");
  const record = {
    schema_version: 1,
    stage: "blind",
    task_id: t.config.task_id ?? t.manifest.task_id ?? null,
    question_id: t.questionId,
    package_sha256: t.packageSha256,
    session_id: receipt.session_id,
    service_id: receipt.service_id ?? null,
    runtime: receipt.runtime ?? null,
    ready_at: receipt.ready_at ?? now(),
    source_receipt_sha256: fileSha256(receiptPath),
    task_config_sha256: t.configSha256,
  };
  writeAtomic(p.receipt, fileText(record));
  return { ready: true, service_receipt: p.receipt, session_id: receipt.session_id };
}

function serviceReceipt(t: BlindTask): Obj {
  const p = paths(t);
  regularFile(p.receipt, "service readiness record");
  const receipt = readJson(p.receipt) as Obj;
  if (receipt.package_sha256 !== t.packageSha256 || receipt.task_config_sha256 !== t.configSha256) fail("service readiness record is not bound to the current package and config");
  return receipt;
}

const pad = (round: number) => String(round).padStart(2, "0");

/** Stage04 record. */
export function blindRecord(taskDir: string, resultPath: string): Obj {
  const t = blindTask(taskDir);
  if (t.protocol.plan) fail("Tack records planned rounds automatically");
  return recordResult(t, serviceReceipt(t), resultPath);
}

/** Import only settled service evidence, in launch order, once per scientific round. */
export function recordServiceResults(task: string, results: string[]): void {
  const t = blindTask(task);
  const receipt = serviceReceipt(t);
  const previous = completedRounds(t);
  // By number: a round graded late has a later number than its directory.
  const byRound = results.map((path) => ({ path, result: readArgument(join(task, path)) })).sort((a, b) => Number(a.result.round) - Number(b.result.round));
  for (const { path, result } of byRound) {
    if (result.status !== "completed") continue;
    const recorded = previous[Number(result.round) - 1];
    if (recorded) {
      if (readArgument(join(t.task, recorded.result)).source_result_sha256 !== fileSha256(join(task, path))) fail("settled service evidence changed");
    } else recordResult(t, receipt, join(task, path));
  }
}

function recordResult(t: BlindTask, receipt: Obj, resultPath: string): Obj {
  const result = readArgument(resultPath);
  const rounds = completedRounds(t);
  if (rounds.some((round) => round.submission_status === "impossibility_submitted")) fail("an impossibility submission awaits separate adjudication; record no further results");
  const round = result.round;
  if (typeof round !== "number" || !Number.isInteger(round) || round < 1 || round > t.protocol.max_blind_rounds) fail("blind result round is outside the configured range");
  if (t.protocol.plan?.mode !== "evaluation" && rounds.some((completed) => completed.passed_candidate)) fail("a completed round passed the analysis threshold; continue with Stage06");
  if (round !== rounds.length + 1) fail("record the next scientific round; completed evidence cannot be overwritten");
  if (typeof result.execution_id !== "string" || !SAFE.test(result.execution_id)) fail("blind result requires a safe execution_id");
  if (result.service_session_id !== receipt.session_id) fail("blind result belongs to another service session");
  if (result.package_sha256 !== undefined && result.package_sha256 !== t.packageSha256) fail("blind result is not bound to the current package");
  const status = result.status;
  if (status !== "completed" && status !== "platform_failure") fail("blind result status must be completed or platform_failure");
  const elapsed = result.elapsed_sec;
  if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < 0 || elapsed > t.timeout) fail("attempt has no locked time limit or exceeded it; record a platform failure and repair execution");
  if (result.solver_context !== "fresh") fail("research-loop blind attempts require solver_context=fresh and isolation evidence");
  const claim = result.submission_status === CLAIM;
  if (claim && (t.questionType !== "inverse-synthesis" || status !== "completed" || result.termination !== "finished" || result.score !== -1)) {
    fail("invalid inverse-synthesis claim");
  }
  let score: number | null = null;
  if (status === "completed") {
    if (typeof result.score !== "number" || !Number.isFinite(result.score) || (!claim && result.score < 0) || result.score > 1) fail("completed blind result score must be between 0 and 1");
    if (result.termination !== "finished" && result.termination !== "time_limit") fail("completed attempt requires termination=finished or time_limit");
    score = result.score as number;
  }
  const passed = !claim && score !== null && (t.protocol.plan
    ? passesScore(result, score, t.protocol.plan.mode === "evaluation" ? undefined : t.protocol.analysis_threshold)
    : score > t.protocol.analysis_threshold);
  const dir = join(paths(t).blind, `round-${pad(round as number)}`);
  const record = {
    schema_version: 1,
    stage: "blind",
    mode: "blind",
    submission_status: claim ? CLAIM : undefined,
    argument_receipt: claim ? collectArgument(t.task,result.submission,join(dir,"impossibility")) : undefined,
    round,
    execution_id: result.execution_id,
    model: result.model, harness: result.harness, attempt: result.attempt,
    service_session_id: receipt.session_id,
    task_config_sha256: t.configSha256,
    package_sha256: t.packageSha256,
    status,
    score: score === null ? null : new Real(score),
    passed_candidate: passed,
    submitted: result.submitted,
    submission: result.submission ?? null,
    diagnostics: result.diagnostics ?? null,
    elapsed_sec: elapsed,
    termination: result.termination ?? null,
    solver_context: result.solver_context,
    recorded_at: now(),
    source_result_sha256: fileSha256(resultPath),
  };

  const target = status === "completed" ? join(dir, "result.json") : join(dir, `platform-${result.execution_id as string}.json`);
  writeAtomic(target, fileText(record));
  if (status === "completed") {
    const next = [...rounds, { round: round as number, result: rel(t, target), score: score!, passed_candidate: passed, submission_status: record.submission_status }].sort((a, b) => a.round - b.round);
    writeAtomic(paths(t).index, fileText({ schema_version: 1, rounds: next.map((entry) => ({ ...entry, score: new Real(entry.score) })) }));
  }
  return { passed_candidate: passed, recorded: true, result: target, round, status };
}

/** Stage04 decide. */
export function blindDecide(taskDir: string, decisionPath: string): Obj {
  const t = blindTask(taskDir);
  const receipt = serviceReceipt(t);
  const decision = readArgument(decisionPath);
  const rounds = completedRounds(t);
  const reportPath = paths(t).report;
  const report = t.protocol.plan ? readArgument(reportPath) : undefined;
  if (report?.routing === "running") fail("rounds of this plan are still open; wait for Tack's notice before deciding");
  const planFault = FAULT_ROUTES.includes(report?.routing) && decision.validation_fault === true && decision.action === "needs_review";
  if (rounds.length === 0 && !planFault) fail("an Agent decision requires a completed blind result");
  if (report && (report.package_sha256 !== t.packageSha256 || report.task_config_sha256 !== t.configSha256 || report.service_session_id !== receipt.session_id ||
      report.completed !== rounds.filter((r) => r.submission_status !== CLAIM).length || (decision.action !== "needs_review" && decision.action !== report.routing))) fail("decision does not match the bound validation report");
  const latest: Round = rounds.at(-1) ?? { round: 0, result: rel(t, reportPath), score: 0, passed_candidate: false };
  if (decision.stage !== undefined && decision.stage !== "blind") fail("blind decision has an invalid stage");
  if (decision.round !== undefined && decision.round !== latest.round) fail("blind decision must refer to the latest completed round");
  const action = decision.action;
  if (typeof action !== "string" || !ACTIONS.includes(action)) fail(`blind decision action must be one of ${ACTIONS.join(", ")}`);
  const fault = decision.validation_fault === true;
  if (report && (action === "blind_resisted" || action === "evaluation_complete")) {
    requireQualityReview(decision.quality_review, report, fileSha256(reportPath));
  }
  const isClaim = latest.submission_status === CLAIM;
  if (isClaim) {
    if (fault || existsSync(join(paths(t).validation,"adjudication.json"))) fail("impossibility is a dedicated review, not a validation fault");
    if (action !== "needs_review") fail("an impossibility submission routes only to needs_review");
  } else if (action === "needs_review") {
    if (!latest.passed_candidate && latest.round < t.protocol.max_blind_rounds && !fault) fail("early review requires evidence of a validation fault");
  } else {
    const expected = route(latest.passed_candidate, latest.round, t.protocol);
    if (action !== expected) fail(`research-loop-v2 must route to ${expected}; Stage05 is disabled`);
  }
  const record = {
    schema_version: 1,
    stage: "blind",
    action,
    round: latest.round,
    score: rounds.length === 0 ? null : new Real(latest.score),
    decision_kind: isClaim ? CLAIM : undefined,
    claim_sha256: isClaim ? fileSha256(join(t.task,latest.result)) : undefined,
    evaluation_sha256: report && fileSha256(reportPath),
    quality_review: decision.quality_review,
    analysis_threshold: new Real(t.protocol.analysis_threshold),
    workflow: t.protocol.workflow,
    task_id: t.config.task_id ?? t.manifest.task_id ?? null,
    question_id: t.questionId,
    package_sha256: t.packageSha256,
    service_session_id: receipt.session_id,
    task_config_sha256: t.configSha256,
    validation_fault: fault,
    rationale: decision.rationale ?? "",
    evidence: decision.evidence ?? [latest.result],
    decided_at: now(),
  };
  const p = paths(t);
  writeAtomic(p.decision, fileText(record));
  writeAtomic(p.changelog, fileText(record));
  return { decision: p.decision, ...(isClaim && {evidence_id:fileSha256(p.decision)}), next_stage: NEXT_STAGE[action as string], ready: true, signal: action };
}

/** Stage04 resolve-review. */
export function blindResolveReview(taskDir: string, reviewPath: string): Obj {
  const t = blindTask(taskDir);
  const receipt = serviceReceipt(t);
  const p = paths(t);
  regularFile(p.decision, "current validation decision");
  const review = readArgument(reviewPath);
  if (review.ready !== true) fail("review resolution must declare ready=true");
  const next = review.next_action;
  if (typeof next !== "string" || !["needs_analysis", "blind_resisted", "evaluation_complete", "continue_blind"].includes(next)) fail("review resolution next_action must match the validation route");
  if (typeof review.rationale !== "string" || review.rationale.trim() === "") fail("review resolution requires a rationale");
  if (!Array.isArray(review.evidence) || review.evidence.length === 0 || !review.evidence.every((item) => typeof item === "string" && item.trim() !== "")) fail("review resolution requires evidence paths");
  const current = readJson(p.decision) as Obj;
  if (current.action !== "needs_review") fail("current validation decision is not needs_review");
  if (current.package_sha256 !== t.packageSha256 || current.service_session_id !== receipt.session_id || current.task_config_sha256 !== t.configSha256) fail("current validation decision is not bound to the current package, session and config");
  const rounds = completedRounds(t);
  if (rounds.length === 0) fail("an Agent decision requires a completed blind result");
  const latest = rounds.at(-1)!;
  if (latest.submission_status === "impossibility_submitted") fail("an impossibility submission routes only to needs_review");
  const expected = route(latest.passed_candidate, latest.round, t.protocol);
  if (next !== expected) fail(`research-loop-v2 must route to ${expected}; Stage05 is disabled`);
  if (t.protocol.plan && (next === "blind_resisted" || next === "evaluation_complete")) {
    const report = readArgument(p.report);
    const evidenceId = fileSha256(p.report);
    if (current.evaluation_sha256 !== evidenceId || report.routing !== next) fail("stale or incomplete validation report");
    requireQualityReview(review.quality_review, report, evidenceId);
  }
  const reviewSha256 = fileSha256(reviewPath);
  const archive = join(p.reviews, `review-${canonicalSha256(review).slice(0, 24)}.json`);
  writeAtomic(archive, fileText(withReals({ ...current, review_resolution_sha256: reviewSha256 })));
  const record = {
    schema_version: 1,
    stage: "blind",
    action: next,
    round: current.round,
    score: current.score,
    evaluation_sha256: current.evaluation_sha256,
    quality_review: review.quality_review,
    analysis_threshold: current.analysis_threshold,
    workflow: current.workflow,
    task_id: t.config.task_id ?? t.manifest.task_id ?? null,
    question_id: t.questionId,
    package_sha256: t.packageSha256,
    service_session_id: receipt.session_id,
    task_config_sha256: t.configSha256,
    rationale: review.rationale,
    evidence: review.evidence,
    review_resolution: rel(t, archive),
    review_resolution_sha256: reviewSha256,
    decided_at: now(),
  };
  writeAtomic(p.decision, fileText(withReals(record)));
  writeAtomic(p.changelog, fileText(withReals(record)));
  return { decision: p.decision, next_stage: NEXT_STAGE[next as string], ready: true, review_history: archive, signal: next };
}

/** Scores and thresholds read back from a file keep their real spelling. */
function withReals(value: Obj): Obj {
  const out: Obj = { ...value };
  for (const key of ["score", "analysis_threshold"]) if (typeof out[key] === "number") out[key] = new Real(out[key] as number);
  return out;
}

/** Keep the independent scientific opinion separate from the numerical scoreboard. */
export function adjudicate(taskDir: string, reviewPath: string): Obj {
  const t = blindTask(taskDir);
  const p = paths(t);
  const decision = readArgument(p.decision);
  const latest = completedRounds(t).at(-1);
  const review = readArgument(reviewPath);
  const target = join(p.validation,"adjudication.json");
  if (existsSync(target)) throw new FlowError("claim already adjudicated");
  if (!latest || latest.submission_status !== CLAIM || decision.decision_kind !== CLAIM || decision.action !== "needs_review" ||
      decision.round !== latest.round || decision.package_sha256 !== t.packageSha256 || decision.task_config_sha256 !== t.configSha256 ||
      decision.service_session_id !== serviceReceipt(t).session_id || decision.claim_sha256 !== fileSha256(join(t.task,latest.result)) ||
      review.evidence_id !== fileSha256(p.decision) ||
      (t.protocol.plan && decision.evaluation_sha256 !== fileSha256(p.report))) throw new FlowError("stale claim evidence");
  const record = readArgument(join(t.task,latest.result));
  const receipt = record.argument_receipt;
  if (!isObject(receipt) || canonicalSha256(receipt.files) !== canonicalSha256(listing(join(dirname(join(t.task,latest.result)), "impossibility")))) {
    throw new FlowError("claim files changed");
  }
  if (Object.keys(review).length !== 4 || typeof review.reviewer !== "string" || !review.reviewer.trim() ||
      review.reviewer.trim().toLowerCase() === String(record.model).trim().toLowerCase() ||
      typeof review.rationale !== "string" || !review.rationale.trim() || typeof review.decision !== "string" || !["upheld","dismissed","inconclusive"].includes(review.decision)) {
    throw new FlowError("independent reviewer, decision, rationale and evidence_id required; no numerical score");
  }
  writeAtomic(target,fileText({ ...review, recorded_at:now(), claim_sha256:decision.claim_sha256 }));
  return { adjudication:target, signal:"adjudicated", decision:review.decision };
}
