/**
 * Stage01 — inputs and environment readiness (taskforge_intake).
 *
 * `prepare` validates the request, fixes the task's identity and snapshots the
 * materials, brief, source package and question-type skillbank into the task
 * directory, writing `inputs/question-config.json`; `finalize` records the
 * agent's environment check and, when ready, publishes
 * `inputs/input-manifest.json`. Behaviour: docs/specs/question-flow/01-02-intake-brief.md.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, fsyncSync, renameSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FlowError, copySnapshot, fileSha256, listing, refuseLinks, removeTree, resolveInput, writeAtomic, type FileEntry } from "./files.js";
import { Real, canonicalSha256, fileText, type Json } from "./json.js";
import { verifySkillbank } from "./stage-inputs.js";
import { checkedSources, indexSources } from "./sources.js";
import { ANALYSIS_THRESHOLD, validationPlan } from "./validation.js";

const MODES = ["author-only", "author-and-validate", "validate-only"] as const;
const BRIEF_MODES = ["provided", "agent", "system"];
const RESEARCHER_TEXT = ["harness", "model", "model_env", "model_source", "api_key_env", "base_url_env"] as const;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const EPOCH_MS = 1704067200000;

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

function fail(message: string): never {
  throw new FlowError(message);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function nonEmptyList(value: unknown, message: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isNonEmpty)) fail(message);
  return value as string[];
}

function existingInput(path: string): string {
  const resolved = resolveInput(path);
  if (!existsSync(resolved)) fail(`input must be an existing file or directory: ${resolved}`);
  refuseLinks(resolved);
  return resolved;
}

function existingDirectory(path: string): string {
  const resolved = resolveInput(path);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) fail(`input must be an existing directory: ${resolved}`);
  refuseLinks(resolved);
  return resolved;
}

interface Request {
  artifactRoot: string;
  materials: string[];
  brief: { mode: string; path?: string };
  execution: { mode: string; question_type: string; profile: string };
  requirements: Obj;
  validation: Obj;
  researcher: Obj;
  skillbank: string[];
  sourcePackage: string | null;
  taskId?: string;
  questionId?: string;
}

function parseRequest(raw: unknown): Request {
  if (!isObject(raw) || raw.schema_version !== 1 || typeof raw.schema_version !== "number") fail("request schema_version must be 1");
  if (!isNonEmpty(raw.artifact_root)) fail("artifact_root must be a non-empty string");
  const materials = nonEmptyList(raw.materials, "materials must be a non-empty list of paths");
  const briefRaw = raw.brief ?? { mode: "agent" };
  if (!isObject(briefRaw) || typeof briefRaw.mode !== "string" || !BRIEF_MODES.includes(briefRaw.mode)) fail("brief.mode must be provided, agent, or system");
  if (briefRaw.mode === "provided" && !isNonEmpty(briefRaw.path)) fail("brief.path must be a non-empty string");
  const execution = raw.execution;
  if (!isObject(execution)) fail("execution must be an object");
  const mode = typeof execution.mode === "string" ? execution.mode.trim() : execution.mode;
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) fail(`unsupported execution.mode: ${String(execution.mode)}`);
  if (!isNonEmpty(execution.question_type)) fail("execution.question_type must be a non-empty string");
  const profileRaw = execution.profile ?? "default";
  if (!isNonEmpty(profileRaw)) fail("execution.profile must be a non-empty string");
  const requirements = raw.requirements ?? {};
  if (!isObject(requirements)) fail("requirements must be an object");
  const validationRaw = raw.validation ?? {};
  if (!isObject(validationRaw)) fail("validation must be an object");
  const workflow = validationRaw.workflow ?? "research-loop-v2";
  if (workflow !== "research-loop-v2") fail("validation.workflow must be research-loop-v2");
  const threshold = validationRaw.analysis_threshold ?? ANALYSIS_THRESHOLD;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) fail("validation.analysis_threshold must be finite and within [0,1]");
  const hint = validationRaw.hint_enabled ?? false;
  if (hint !== false) fail("research-loop-v2 requires hint_enabled=false");
  const validation: Obj = { workflow, analysis_threshold: new Real(threshold), hint_enabled: false, ...validationPlan(validationRaw, mode) };
  const researcherRaw = raw.researcher ?? {};
  if (!isObject(researcherRaw)) fail("researcher must be an object");
  const researcher: Obj = {};
  for (const key of RESEARCHER_TEXT) {
    if (!(key in researcherRaw)) continue;
    if (!isNonEmpty(researcherRaw[key])) fail(`researcher.${key} must be a non-empty string`);
    researcher[key] = (researcherRaw[key] as string).trim();
  }
  if ("timeout_sec" in researcherRaw) {
    const timeout = researcherRaw.timeout_sec;
    if (!isInteger(timeout) || timeout < 1) fail("researcher.timeout_sec must be a positive integer");
    researcher.timeout_sec = timeout;
  }
  if (raw.skillbank === undefined || raw.skillbank === null) fail("skillbank must list the bound Skill files or directories");
  const skillbank = nonEmptyList(raw.skillbank, "skillbank must be a non-empty list of paths when provided");
  let sourcePackage: string | null = null;
  if (mode === "validate-only") {
    if (!isNonEmpty(raw.source_package)) fail("source_package must be a non-empty string");
    sourcePackage = raw.source_package;
  }
  let taskId: string | undefined;
  if (raw.task_id !== undefined) {
    if (typeof raw.task_id !== "string" || !UUID.test(raw.task_id)) fail("task_id must be a UUID string");
    const canonicalId = raw.task_id.toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(canonicalId)) fail("task_id must use canonical UUID spelling");
    taskId = canonicalId;
  }
  let questionId: string | undefined;
  if (raw.question_id !== undefined) {
    if (typeof raw.question_id === "boolean" || !(typeof raw.question_id === "string" || isInteger(raw.question_id))) fail("question_id must be a string or integer");
    questionId = String(raw.question_id);
    if (!SAFE_ID.test(questionId)) fail("identity must be a safe non-empty path component");
  }
  return {
    artifactRoot: raw.artifact_root,
    materials,
    brief: briefRaw.mode === "provided" ? { mode: "provided", path: briefRaw.path as string } : { mode: briefRaw.mode },
    execution: { mode, question_type: execution.question_type.trim(), profile: profileRaw.trim() },
    requirements,
    validation,
    researcher,
    skillbank,
    sourcePackage,
    ...(taskId !== undefined && { taskId }),
    ...(questionId !== undefined && { questionId }),
  };
}

/** The node number of the question id generator. */
function nodeId(): number {
  const raw = process.env.TACK_TASKFORGE_NODE_ID;
  if (raw === undefined || raw === "") return Number.parseInt(createHash("sha256").update(hostname()).digest("hex").slice(0, 8), 16) % 1024;
  if (!/^-?\d+$/.test(raw.trim())) fail("question id node must be an integer");
  const node = Number(raw.trim());
  if (node < 0 || node > 1023) fail("question id node must be within [0,1023]");
  return node;
}

/** A Snowflake question id: 41-bit milliseconds since 2024-01-01, 10-bit node, 12-bit sequence. */
export function newQuestionId(now = Date.now()): string {
  const node = nodeId();
  const dir = process.env.TACK_TASKFORGE_ID_STATE_DIR || join(tmpdir(), "taskforge-intake");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, `snowflake-${node}.lock`);
  const state = join(dir, `snowflake-${node}.state`);
  let fd: number | undefined;
  for (let attempt = 0; fd === undefined; attempt++) {
    try {
      fd = openSync(lock, "wx");
    } catch {
      if (attempt > 2000) fail("question id generator is locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    const previous = existsSync(state) ? BigInt(readFileSync(state, "utf8").trim() || "-1") : -1n;
    const counter = BigInt(now - EPOCH_MS) * 4096n > previous + 1n ? BigInt(now - EPOCH_MS) * 4096n : previous + 1n;
    if (counter / 4096n >= 1n << 41n) fail("question id timestamp is exhausted");
    const temporary = `${state}.tmp`;
    writeFileSync(temporary, String(counter));
    const handle = openSync(temporary, "r");
    fsyncSync(handle);
    closeSync(handle);
    renameSync(temporary, state);
    return String(((counter / 4096n) << 22n) | (BigInt(node) << 12n) | (counter % 4096n));
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

function pad(index: number): string {
  return String(index).padStart(3, "0");
}

function snapshotEntry(source: string, stored: string, files: FileEntry[]): Obj {
  return { source, stored, files: files as unknown as Json };
}

export interface PrepareResult {
  task_id: string;
  question_id: string;
  task_dir: string;
  prepared: true;
  ready: false;
  question_config: string;
  next: string;
}

/** Stage01 prepare. */
export async function intakePrepare(raw: unknown): Promise<PrepareResult> {
  const request = parseRequest(raw);
  const root = resolveInput(request.artifactRoot);
  const taskId = request.taskId ?? randomUUID();
  const task = join(root, taskId);
  const configPath = join(task, "inputs", "question-config.json");
  let questionId = request.questionId;
  if (existsSync(configPath)) {
    let existing: unknown;
    try {
      existing = readJson(configPath);
    } catch {
      fail("existing question config is not valid JSON");
    }
    const recorded = isObject(existing) ? existing : {};
    if (recorded.task_id !== undefined && recorded.task_id !== taskId) fail("task_id does not match the existing task");
    if (typeof recorded.question_id === "string") {
      if (questionId !== undefined && questionId !== recorded.question_id) fail("question_id cannot change within an existing task directory");
      questionId = recorded.question_id;
    }
  }
  questionId ??= newQuestionId();
  mkdirSync(task, { recursive: true });
  // Not atomic, by design of the stage: the old readiness is withdrawn first, then each snapshot is
  // checked and taken in turn (materials, brief, source package, skillbank); a refusal part-way
  // leaves the snapshots already taken.
  rmSync(join(task, "inputs", "input-manifest.json"), { force: true });
  const materialsDir = join(task, "inputs", "materials");
  removeTree(materialsDir);
  mkdirSync(materialsDir, { recursive: true });
  const materialEntries = request.materials.map((path, index) => {
    const source = existingInput(path);
    const stored = `inputs/materials/${pad(index + 1)}-${basename(source)}`;
    copySnapshot(source, join(task, stored));
    return snapshotEntry(source, stored, listing(join(task, stored)));
  });
  const briefDir = join(task, "inputs", "brief");
  removeTree(briefDir);
  let briefRecord: Obj = { mode: request.brief.mode };
  if (request.brief.mode === "provided") {
    const brief = existingInput(request.brief.path!);
    const stored = `inputs/brief/${basename(brief)}`;
    copySnapshot(brief, join(task, stored));
    briefRecord = { mode: "provided", stored, files: listing(join(task, stored)) as unknown as Json };
  }
  const packageDir = join(task, "inputs", "source-package");
  removeTree(packageDir);
  let packageRecord: Obj | null = null;
  if (request.sourcePackage !== null) {
    const sourcePackage = existingDirectory(request.sourcePackage);
    copySnapshot(sourcePackage, packageDir);
    packageRecord = snapshotEntry(sourcePackage, "inputs/source-package", listing(packageDir));
  }
  const skillDir = join(task, "skillbank");
  removeTree(skillDir);
  mkdirSync(skillDir, { recursive: true });
  const skillEntries = request.skillbank.map((path, index) => {
    const source = existingInput(path);
    const stored = `skillbank/${pad(index + 1)}-${basename(source)}`;
    copySnapshot(source, join(task, stored));
    return snapshotEntry(source, stored, listing(join(task, stored)));
  });
  const skillManifest = join(skillDir, "manifest.json");
  writeAtomic(skillManifest, fileText({ schema_version: 1, entries: skillEntries }));
  const config = {
    schema_version: 1,
    task_id: taskId,
    question_id: questionId,
    execution: request.execution,
    research_process: "live-inquiry-v1",
    requirements: request.requirements,
    validation: request.validation,
    researcher: request.researcher,
    brief: briefRecord,
    materials: materialEntries,
    citation_index: await indexSources(task, request.execution.mode),
    source_package: packageRecord,
    skillbank: { root: "skillbank", manifest: "skillbank/manifest.json", sha256: fileSha256(skillManifest) },
  };
  verifySkillbank(task, config);
  writeAtomic(configPath, fileText(config));
  for (const part of ["problems", "trace", "changelog"]) mkdirSync(join(task, "artifacts", questionId, "v1", part), { recursive: true });
  return { task_id: taskId, question_id: questionId, task_dir: task, prepared: true, ready: false, question_config: configPath, next: "agent must provide environment config, then call finalize" };
}

const ISO = /^\d{4}-\d{2}-\d{2}([T ]\d{2}(:?\d{2}(:?\d{2}([.,]\d{1,6})?)?)?([+-]\d{2}(:?\d{2}(:?\d{2}([.,]\d{1,6})?)?)?)?)?$/;

function environmentConfig(raw: unknown): Obj {
  if (!isObject(raw) || raw.schema_version !== 1 || typeof raw.schema_version !== "number") fail("environment config schema_version must be 1");
  if (typeof raw.ready !== "boolean") fail("environment config ready must be a boolean");
  if (!raw.ready) {
    const checks = raw.checks ?? [];
    if (!Array.isArray(checks)) fail("checks must be a list");
    return {
      schema_version: 1,
      ready: false,
      checked_by: String(raw.checked_by ?? "agent"),
      checked_at: String(raw.checked_at ?? ""),
      checks: checks as Json,
      runtime: isObject(raw.runtime) ? (raw.runtime as Json) : {},
    };
  }
  if (!isNonEmpty(raw.checked_by)) fail("checked_by must be a non-empty string");
  if (!isNonEmpty(raw.checked_at) || !ISO.test(raw.checked_at.replace(/Z$/, "+00:00"))) fail("checked_at must be an ISO-8601 timestamp");
  const checks = raw.checks ?? [];
  if (!Array.isArray(checks)) fail("checks must be a list");
  checks.forEach((check, index) => {
    if (!isObject(check) || !isNonEmpty(check.name)) fail(`checks[${index}] requires a name`);
  });
  const runtime = raw.runtime ?? {};
  if (!isObject(runtime)) fail("runtime must be an object");
  return { schema_version: 1, ready: true, checked_by: raw.checked_by, checked_at: raw.checked_at, checks: checks as Json, runtime: runtime as Json };
}

/** Stage01 finalize. */
export function intakeFinalize(taskDir: string, rawEnvironment: unknown): Obj {
  const task = resolveInput(taskDir);
  const configPath = join(task, "inputs", "question-config.json");
  if (!existsSync(configPath)) fail("prepare must run before finalize");
  const environment = environmentConfig(rawEnvironment);
  const environmentPath = join(task, "inputs", "environment-config.json");
  writeAtomic(environmentPath, fileText(environment));
  const config = readJson(configPath) as Obj;
  verifySkillbank(task, config);
  checkedSources(task, config);
  const identity = { task_id: config.task_id, question_id: config.question_id, task_dir: task };
  if (environment.ready !== true) return { ...identity, ready: false };
  const skillManifest = join(task, "skillbank", "manifest.json");
  if (!existsSync(skillManifest)) fail("skillbank manifest is missing");
  const questionId = String(config.question_id);
  const revision = `artifacts/${questionId}/v1`;
  const validation = config.validation === undefined ? { intent: "solvability" } : config.validation;
  const files = { question_config: "inputs/question-config.json", environment_config: "inputs/environment-config.json", skillbank_manifest: "skillbank/manifest.json" };
  const manifest: Obj = {
    schema_version: 1,
    status: "ready",
    task_id: config.task_id,
    question_id: config.question_id,
    execution: config.execution,
    requirements: config.requirements,
    researcher: config.researcher,
    validation: realThreshold(validation),
    files,
    file_sha256: { question_config: fileSha256(configPath), environment_config: fileSha256(environmentPath), skillbank_manifest: fileSha256(skillManifest) },
    source_package: config.source_package ?? null,
    artifacts: { revision_root: revision, problems: `${revision}/problems`, trace: `${revision}/trace`, changelog: `${revision}/changelog` },
  };
  manifest.manifest_sha256 = canonicalSha256(manifest);
  const manifestPath = join(task, "inputs", "input-manifest.json");
  writeAtomic(manifestPath, fileText(manifest));
  return { ...identity, ready: true, manifest: manifestPath };
}

/** The threshold read back from a file keeps its real spelling. */
function realThreshold(validation: unknown): unknown {
  if (!isObject(validation) || typeof validation.analysis_threshold !== "number") return validation;
  return { ...validation, analysis_threshold: new Real(validation.analysis_threshold) };
}
