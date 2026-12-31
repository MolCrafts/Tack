/**
 * Stage08 — freeze and publication (taskforge_publish).
 *
 * The agent edits a candidate copy of the current package (the statement in
 * three files and interpretation.md; every other file byte-identical) and
 * records an editorial review bound to the source and candidate digests. The
 * program checks the edit scope, the package structure and the terminal
 * evidence (a blind_resisted decision for publication, or the finished author
 * review for an author-only freeze), delivers problem/, source_materials/ and
 * trace/ atomically and records the freeze or publication. Behaviour:
 * docs/specs/question-flow/00-08-overall-publish.md.
 */
import { execFileSync } from "node:child_process";
import { cpSync, linkSync, mkdtempSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { directoryDigest, dropCaches, isCachePath, publishedDigest, stagePackageDigest } from "./digest.js";
import { FlowError, bySegments, fileSha256, listing, writeAtomic } from "./files.js";
import { Real, canonicalSha256, fileText, sha256Hex } from "./json.js";
import { requireInquiry, verifiedJournal } from "./research.js";
import { checkResourceJson } from "./author.js";
import { now, readRegularJson } from "./experience.js";
import { verifiedBriefCitations } from "./sources.js";
import { isObject, readyTask, type Obj } from "./stage-inputs.js";
import { ANALYSIS_THRESHOLD, configuredPlan, evaluationPath, requireQualityReview, requiredSamples, validSample } from "./validation.js";
import { guidanceRoot } from "../shared/guidance.js";

const fail = (message: string): never => {
  throw new FlowError(message);
};
const PROSE = ["instruction.md", "instruction_ch.md", "instruction_en.md", "interpretation.md"];
const LANGUAGES = ["instruction_ch.md", "instruction_en.md"];
const LAYOUT = ["problem", "source_materials", "trace"];
const REQUIRED_FILES = ["instruction.md", "instruction_ch.md", "instruction_en.md", "interpretation.md", "task.toml", "environment/resources.yaml", "environment/resource.json", "tests/test.sh"];
const REQUIRED_DIRECTORIES = ["environment", "tests"];
const DIFFICULTY_DIRS = ["high", "medium", "midium", "miduem", "low"];
const INSTRUCTION = "Read the Stage08 Skill and source package. Rewrite the statement for non-specialists without changing scientific design, difficulty, formulas, parameters or submission rules. Organize reader-navigable sections as appropriate; preserve meaning, not wording or paragraph order. Assess readability from the actual candidate first, citing specific passages or sections; author records and interpretation.md cannot compensate for a confusing statement. Keep all files except instruction files and interpretation.md byte-identical. New tools or scientific conditions require design revision. Write a plain-language scientific question explanation to interpretation.md in the candidate package, delivered as problem/interpretation.md, covering the research problem, research value, prior work, remaining limitations, task objectives, evaluation and what the results can establish. Explain baselines, reproduction or performance improvements only when the actual task includes them; do not add research requirements or claim unperformed experiments to fill the explanation. Record equivalence and readability reviews in inputs/publish/editorial-review.json bound to source and candidate digests. Then use freeze for author-only scope, or finalize for the validated publication route, delivering the complete bundle to the requested delivery_path.";

type Mode = "publish" | "freeze";

function refuseLinks(path: string, what: string): void {
  if (lstatSync(path).isSymbolicLink()) fail(`${what} must not contain symlinks: ${path}`);
  if (!lstatSync(path).isDirectory()) return;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isSymbolicLink()) fail(`${what} must not contain symlinks: ${child}`);
    if (entry.isDirectory()) refuseLinks(child, what);
  }
}

interface PublishSource {
  task: string;
  manifest: Obj;
  config: Obj;
  questionId: string;
  taskId: unknown;
  sourceRel: string;
  sourceRoot: string;
  sourceSha256: string;
  revisionRoot: string;
}

function loadPublishSource(taskDir: string): PublishSource {
  const { task, manifest, config, questionId } = readyTask(taskDir);
  const record = manifest.current_package ?? manifest.initial_package;
  if (!isObject(record) || typeof record.root !== "string" || typeof record.sha256 !== "string") fail("task manifest has no package record");
  const root = (record as Obj).root as string;
  if (root !== `artifacts/${questionId}/${basename(dirname(root))}/problems` || !/^v[1-9]\d*$/.test(basename(dirname(root)))) fail(`package root is not a revision package: ${root}`);
  const sourceRoot = join(task, root);
  if (!existsSync(sourceRoot) || !statSync(sourceRoot).isDirectory()) fail(`source package is missing: ${root}`);
  refuseLinks(sourceRoot, "source package");
  const sourceSha256 = publishedDigest(sourceRoot, (record as Obj).sha256);
  if (sourceSha256 !== (record as Obj).sha256) fail("source package changed after publication");
  return { task, manifest, config, questionId, taskId: config.task_id ?? manifest.task_id, sourceRel: root, sourceRoot, sourceSha256, revisionRoot: dirname(root) };
}

function terminalValidation(source: PublishSource, mode: Mode): Obj {
  const execution = source.config.execution as Obj;
  if (mode === "freeze") {
    if (execution.mode !== "author-only") fail("author freeze requires execution.mode=author-only");
    const stage = basename(source.revisionRoot) === "v1" ? "author" : "difficulty";
    const inputs = stage === "author"
      ? { brief_json: fileSha256(join(source.task, "inputs", "brief", "QuestionDesignBrief.json")), brief_markdown: fileSha256(join(source.task, "inputs", "brief", "QuestionDesignBrief.md")) }
      : ("recorded" as const);
    const receipt = requireInquiry(source.task, stage, inputs, [source.sourceRoot]);
    const journal = verifiedJournal(source.task) as { runs: { stage: string; events: { kind: string; data: Obj }[] }[] };
    const run = [...journal.runs].reverse().find((candidate) => candidate.stage === stage)!;
    const review = [...run.events].reverse().find((event) => event.kind === "review")!;
    return { kind: "author-review-only", round: null, review: { decision: "accept", text: review.data.text }, research_process: receipt, validation_status: "not_performed" };
  }
  const validation = isObject(source.config.validation) ? source.config.validation : {};
  if ((validation.workflow ?? "research-loop-v2") !== "research-loop-v2") fail("validation.workflow must be research-loop-v2");
  const threshold = validation.analysis_threshold ?? ANALYSIS_THRESHOLD;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) fail("validation.analysis_threshold must be finite and within [0,1]");
  if ((validation.hint_enabled ?? false) !== false) fail("research-loop-v2 requires hint_enabled=false");
  const decisionRel = `${source.revisionRoot}/trace/validation/decision.json`;
  const decisionPath = join(source.task, decisionRel);
  if (!existsSync(decisionPath) || lstatSync(decisionPath).isSymbolicLink() || !lstatSync(decisionPath).isFile()) fail(`blind decision must be an existing regular file: ${decisionPath}`);
  const decision = readRegularJson(decisionPath);
  const plan = configuredPlan(source.config);
  const expected = plan?.mode === "evaluation" ? "evaluation_complete" : "blind_resisted";
  if (decision.action !== expected) fail(`publication requires a ${expected} decision`);
  if (plan) {
    const report = evaluationPath(join(source.task, source.revisionRoot));
    const evaluation = readRegularJson(report);
    const count = requiredSamples(plan);
    if (decision.evaluation_sha256 !== fileSha256(report) || evaluation.completed !== count || decision.round !== count || evaluation.routing !== expected ||
        evaluation.service_session_id !== decision.service_session_id || evaluation.package_sha256 !== source.sourceSha256 ||
        evaluation.task_config_sha256 !== decision.task_config_sha256) fail("validation report is incomplete or changed after review");
    requireQualityReview(decision.quality_review, evaluation, fileSha256(report));
  }
  if (decision.package_sha256 !== source.sourceSha256) fail("blind decision is not bound to the source package");
  if (decision.task_config_sha256 !== canonicalSha256(source.config)) fail("task protocol changed after terminal validation; validate again");
  if (decision.question_id !== source.questionId || decision.task_id !== source.taskId) fail("blind decision belongs to another task or question");
  return { decision: withReals(decision), path: decisionRel };
}

function withReals(decision: Obj): Obj {
  const out = { ...decision };
  for (const key of ["score", "analysis_threshold"]) if (typeof out[key] === "number") out[key] = new Real(out[key] as number);
  return out;
}

function stageSkill(): { root: string; digest: string } {
  const root = join(guidanceRoot(), "taskforge_publish", "skill");
  return { root, digest: directoryDigest(root) };
}

function prepare(taskDir: string, outputDir: string, mode: Mode): Obj {
  const source = loadPublishSource(taskDir);
  const terminal = terminalValidation(source, mode);
  const delivery = resolve(outputDir);
  const context = {
    schema_version: 1,
    stage: "publish",
    mode,
    task_id: source.taskId,
    question_id: source.questionId,
    question_type: (source.config.execution as Obj).question_type,
    source_package: source.sourceRel,
    source_package_sha256: source.sourceSha256,
    source_revision: basename(source.revisionRoot),
    terminal_validation: terminal,
    delivery_path: delivery,
    delivery_layout: mode === "publish" && configuredPlan(source.config) ? [...LAYOUT, "evaluation.json", "trajectories"] : LAYOUT,
    interpretation_file: "problem/interpretation.md",
    required_interpretation_file: "interpretation.md",
    required_language_files: LANGUAGES,
    stage_skill: stageSkill(),
    instruction: INSTRUCTION,
  };
  const contextPath = join(source.task, "inputs", "publish", "agent-context.json");
  writeAtomic(contextPath, fileText(context));
  return { prepared: true, task_dir: source.task, context: contextPath, source_package_sha256: source.sourceSha256, delivery_path: delivery, terminal_validation: terminal };
}

export const publishPrepare = (taskDir: string, outputDir: string) => prepare(taskDir, outputDir, "publish");
export const freezePrepare = (taskDir: string, outputDir: string) => prepare(taskDir, outputDir, "freeze");

/** relative path -> file sha256 for every file outside the editable set, without Python's caches. */
function fixedFiles(root: string, editable: Set<string>): Obj {
  const out: Obj = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const rel = relative(root, full).split(sep).join("/");
        if (!editable.has(rel) && !isCachePath(rel)) out[rel] = fileSha256(full);
      }
    }
  };
  walk(root);
  return out;
}

function proseFile(root: string, name: string): string {
  const path = join(root, name);
  if (!existsSync(path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) fail(`${name} must be an existing regular file: ${path}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    return fail(`${name} must be UTF-8 text`);
  }
  if (text.trim() === "") fail(`${name} must not be empty`);
  return text;
}

function editorial(source: PublishSource, candidate: string, candidateSha256: string): Obj {
  const editable = new Set(PROSE);
  if (canonicalSha256(fixedFiles(source.sourceRoot, editable)) !== canonicalSha256(fixedFiles(candidate, editable))) fail("editorial stage may only change prose");
  for (const name of PROSE) proseFile(candidate, name);
  const reviewRel = "inputs/publish/editorial-review.json";
  const reviewPath = join(source.task, reviewRel);
  const review = readRegularJson(reviewPath);
  if (review.decision !== "accept") fail("editorial review has not accepted the candidate");
  if (review.source_package_sha256 !== source.sourceSha256) fail("stale editorial review: source_package_sha256");
  if (review.candidate_package_sha256 !== candidateSha256 && review.candidate_package_sha256 !== directoryDigest(candidate)) fail("stale editorial review: candidate_package_sha256");
  for (const key of ["equivalence_review", "readability_review"]) {
    if (typeof review[key] !== "string" || (review[key] as string).trim() === "") fail(`editorial review missing ${key}`);
  }
  return { path: reviewRel, sha256: fileSha256(reviewPath), review };
}

function checkPackage(candidate: string): void {
  for (const path of REQUIRED_FILES) {
    const full = join(candidate, path);
    if (!existsSync(full) || lstatSync(full).isSymbolicLink() || !lstatSync(full).isFile()) fail(`package is missing required file: ${path}`);
  }
  for (const path of REQUIRED_DIRECTORIES) {
    const full = join(candidate, path);
    if (!existsSync(full) || lstatSync(full).isSymbolicLink() || !lstatSync(full).isDirectory()) fail(`package is missing required directory: ${path}`);
  }
  checkResourceJson(candidate);
  for (const name of DIFFICULTY_DIRS) if (existsSync(join(candidate, name))) fail(`package must not contain difficulty variant ${name}`);
  const toml = readFileSync(join(candidate, "task.toml"), "utf8");
  if (!/^\[task\]\s*$/m.test(toml) || !/^name\s*=\s*(["'])(?=\S).+\1\s*$/m.test(toml)) fail("task.toml requires a [task] name");
  if ((statSync(join(candidate, "tests", "test.sh")).mode & 0o111) === 0) fail("tests/test.sh must be executable");
}

/** Directory digest that includes directories: D\0path\0 for a directory, F\0path\0bytes\0 for a file. */
function treeDigest(root: string): string {
  const entries: { rel: string; dir: boolean }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      entries.push({ rel, dir: entry.isDirectory() });
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  const parts: Buffer[] = [];
  for (const entry of entries.sort((a, b) => bySegments(a.rel, b.rel))) {
    if (entry.dir) parts.push(Buffer.from("D\0"), Buffer.from(entry.rel, "utf8"), Buffer.from([0]));
    else parts.push(Buffer.from("F\0"), Buffer.from(entry.rel, "utf8"), Buffer.from([0]), readFileSync(join(root, entry.rel)), Buffer.from([0]));
  }
  return sha256Hex(Buffer.concat(parts));
}

function copyChildren(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  if (!existsSync(source)) return;
  refuseLinks(source, "delivery source");
  for (const name of readdirSync(source)) cpSync(join(source, name), join(target, name), { recursive: true, preserveTimestamps: true });
}

/** Only validated ATIF and the matching scientific result leave the private execution service. */
function deliverEvaluation(source: PublishSource, staging: string): void {
  const reportPath = evaluationPath(join(source.task, source.revisionRoot));
  const report = readRegularJson(reportPath);
  const root = join(source.task, "atif", basename(source.revisionRoot));
  const index = readRegularJson(join(root, "index.json"));
  if (index.evaluation_sha256 !== fileSha256(reportPath) || !Array.isArray(index.entries) || !Array.isArray(report.attempts)) fail("run taskforge_atif on the completed evaluation");
  const scored = (report.attempts as Obj[]).filter(validSample);
  const entries = index.entries as Obj[];
  if (scored.length !== report.completed || entries.length !== scored.length || new Set(entries.map((e) => e.path)).size !== scored.length) fail("missing validated trajectories; run taskforge_atif");
  for (const result of scored) {
    const entry = entries.find((e) => e.round === result.round);
    if (!entry || typeof entry.path !== "string" || !/^trajectories\/model-\d{3}-[a-zA-Z0-9_-]+\/attempt-\d{3}\/trajectory\.json$/.test(entry.path)) return fail("invalid trajectory index");
    const folder = dirname(entry.path);
    const input = join(root, folder);
    const output = join(staging, folder);
    refuseLinks(input, "trajectory");
    const trajectory = join(input, "trajectory.json");
    const record = join(input, "result.json");
    if (fileSha256(trajectory) !== entry.sha256 || fileSha256(record) !== entry.result_sha256 || canonicalSha256(readRegularJson(record)) !== canonicalSha256(result)) fail("trajectory or result changed after export");
    mkdirSync(output, { recursive: true });
    cpSync(trajectory, join(output, "trajectory.json"));
    cpSync(record, join(output, "result.json"));
    const submission = join(source.task, source.revisionRoot, "trace", "validation", "service", "blind", `round-${String(result.round).padStart(2, "0")}`, "artifacts");
    copyChildren(submission, join(output, "artifacts"));
    if (canonicalSha256(listing(join(output, "artifacts"))) !== result.submission_sha256) fail("submission changed after grading");
  }
  cpSync(reportPath, join(staging, "evaluation.json"));
  cpSync(join(root, "index.json"), join(staging, "trajectories", "index.json"));
}

/** An optional trajectory-only archive. Populate a new staging tree from the
 * reviewed allowlist so stale files in atif/ never enter a distribution. */
export function packTrajectories(taskDir: string): Obj {
  const source = loadPublishSource(taskDir);
  if (!configuredPlan(source.config)) return fail("pack requires a validation plan");
  terminalValidation(source, "publish");
  const root = join(source.task, "atif", basename(source.revisionRoot));
  const archive = join(root, "trajectories.zip");
  if (existsSync(archive)) fail("trajectory archive already exists");
  if (!existsSync(root)) fail("run taskforge_atif first");
  const staging = mkdtempSync(join(root, ".pack-"));
  try {
    deliverEvaluation(source, staging);
    const bytes = listing(staging).reduce((sum, entry) => sum + entry.size, 0);
    if (bytes > 64 * 1024 * 1024) fail("trajectory archive exceeds 64 MiB uncompressed");
    const file = join(staging, "trajectories.zip");
    execFileSync("zip", ["-q", "-X", "-r", file, "evaluation.json", "trajectories"], { cwd: staging, env: { PATH: process.env.PATH } });
    linkSync(file, archive);
    return { archive, bytes: statSync(archive).size, sha256: fileSha256(archive) };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Assemble problem/, source_materials/, trace/ and move them into the delivery path in one rename. */
function deliver(source: PublishSource, candidate: string, delivery: string): string {
  if (existsSync(delivery) && (lstatSync(delivery).isSymbolicLink() || !lstatSync(delivery).isDirectory())) fail(`delivery path must be a directory: ${delivery}`);
  const existing = existsSync(delivery) && readdirSync(delivery).length > 0 ? treeDigest(delivery) : undefined;
  mkdirSync(dirname(delivery), { recursive: true });
  const staging = join(dirname(delivery), `.delivery-${process.pid}-${Date.now()}`);
  try {
    copyChildren(candidate, join(staging, "problem"));
    dropCaches(join(staging, "problem"));
    copyChildren(join(source.task, "inputs", "materials"), join(staging, "source_materials"));
    const trace = join(source.task, source.revisionRoot, "trace");
    if (configuredPlan(source.config) && (source.config.execution as Obj).mode !== "author-only") {
      deliverEvaluation(source, staging);
      // Service workspaces include raw CLI logs and the compute backend's state.
      const service = join(trace, "validation", "service");
      cpSync(trace, join(staging, "trace"), { recursive: true, filter: (path) => {
        if (path === service || path === join(trace, "final")) return false;
        if (lstatSync(path).isSymbolicLink()) fail("symlink in validation evidence");
        return true;
      } });
    } else copyChildren(trace, join(staging, "trace"));
    if (isObject(source.config.skillbank)) {
      copyChildren(join(source.task, "skillbank"), join(staging, "trace", "skillbank"));
    }
    const citations = verifiedBriefCitations(source.task, source.manifest, source.config);
    if (citations) {
      writeAtomic(join(staging, "trace/citations.json"), fileText(citations));
      copyChildren(join(source.task, "inputs/source-text"), join(staging, "trace/source-text"));
      writeAtomic(join(staging, "trace/citation-index.json"), fileText(source.config.citation_index));
    }
    const interpretation = proseFile(candidate, "interpretation.md");
    if (readFileSync(join(staging, "problem", "interpretation.md"), "utf8") !== interpretation) fail("delivered interpretation differs from the candidate");
    const digest = treeDigest(staging);
    if (existing !== undefined) {
      if (existing !== digest) fail("delivery path already contains different content");
      return digest;
    }
    if (existsSync(delivery)) rmSync(delivery, { recursive: true });
    renameSync(staging, delivery);
    return digest;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function complete(taskDir: string, packageDir: string, outputDir: string, mode: Mode): Obj {
  const source = loadPublishSource(taskDir);
  const terminal = terminalValidation(source, mode);
  const delivery = resolve(outputDir);
  const contextPath = join(source.task, "inputs", "publish", "agent-context.json");
  const context = existsSync(contextPath) ? (JSON.parse(readFileSync(contextPath, "utf8")) as Obj) : {};
  // JSON.parse drops the real spelling of 0.0 and 1.0. Restore the same
  // score and threshold tags as terminalValidation before comparing digests.
  const recorded = context.terminal_validation;
  const previous = isObject(recorded) && isObject(recorded.decision)
    ? { ...recorded, decision: withReals(recorded.decision) }
    : recorded;
  if (context.source_package_sha256 !== source.sourceSha256 || canonicalSha256(previous ?? null) !== canonicalSha256(terminal) || context.mode !== mode || resolve(String(context.delivery_path ?? "")) !== delivery) fail("publish context is stale; run prepare again");
  const candidate = resolve(packageDir);
  if (!existsSync(candidate) || lstatSync(packageDir).isSymbolicLink() || !statSync(candidate).isDirectory()) fail(`candidate package must be an existing directory: ${candidate}`);
  refuseLinks(candidate, "candidate package");
  const candidateSha256 = stagePackageDigest(candidate);
  const review = editorial(source, candidate, candidateSha256);
  checkPackage(candidate);
  for (const name of LANGUAGES) proseFile(candidate, name);
  proseFile(candidate, "interpretation.md");
  writeAtomic(join(source.task, source.revisionRoot, "trace", "research-process.json"), fileText(verifiedJournal(source.task)));
  const deliverySha256 = deliver(source, candidate, delivery);
  const signal = mode === "freeze" ? "frozen" : "published";
  const record = {
    schema_version: 1,
    stage: "publish",
    signal,
    task_id: source.taskId,
    question_id: source.questionId,
    source_revision: basename(source.revisionRoot),
    source_package: source.sourceRel,
    source_package_sha256: source.sourceSha256,
    delivery_path: delivery,
    delivery_layout: mode === "publish" && configuredPlan(source.config) ? [...LAYOUT, "evaluation.json", "trajectories"] : LAYOUT,
    interpretation_file: "problem/interpretation.md",
    delivery_sha256: deliverySha256,
    package_sha256: candidateSha256,
    terminal_validation: terminal,
    editorial: review,
    language_files: Object.fromEntries(LANGUAGES.map((name) => [name, fileSha256(join(delivery, "problem", name))])),
    [mode === "freeze" ? "frozen_at" : "published_at"]: now(),
  };
  const name = mode === "freeze" ? "freeze.json" : "publish.json";
  const recordPath = join(source.task, source.revisionRoot, "trace", "final", name);
  writeAtomic(recordPath, fileText(record));
  writeAtomic(join(source.task, source.revisionRoot, "changelog", name), fileText(record));
  const manifest: Obj = { ...source.manifest };
  delete manifest.manifest_sha256;
  manifest[mode === "freeze" ? "final_freeze" : "final_publication"] = record;
  if (isObject(manifest.validation) && typeof manifest.validation.analysis_threshold === "number") manifest.validation = { ...manifest.validation, analysis_threshold: new Real(manifest.validation.analysis_threshold) };
  manifest.manifest_sha256 = canonicalSha256(manifest);
  writeAtomic(join(source.task, "inputs", "input-manifest.json"), fileText(manifest));
  return { ready: true, signal, delivery_path: delivery, delivery_sha256: deliverySha256, record: recordPath };
}

export const publishFinalize = (taskDir: string, packageDir: string, outputDir: string) => complete(taskDir, packageDir, outputDir, "publish");
export const publishFreeze = (taskDir: string, packageDir: string, outputDir: string) => complete(taskDir, packageDir, outputDir, "freeze");
