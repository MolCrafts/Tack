/**
 * A question task directory (spec §6.3) and its Harbor task packages.
 *
 *   <task>/task.json          the task: materials, scope, requirements, state
 *   <task>/materials/         the source materials, copied in
 *   <task>/design/            design notes and the brief (the agent's)
 *   <task>/work/              the agent's working files and computations
 *   <task>/package/vN/        Harbor task packages (task.toml, instruction.md, environment/, tests/, solution/)
 *   <task>/package/vN.frozen.json   the frozen package's file manifest and digest
 *   <task>/blind/vN/<kind>/round-NN/  solver and verifier jobs of one round
 *   <task>/grading/           verdicts, reviews, ATIF
 *   <task>/decisions.jsonl    decision requests and their answers
 *   <task>/records/           harness session records (Harbor agent-logs layout)
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { bindSkill } from "./guidance.js";

export const IMAGE_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;

export type Scope = "author" | "author-and-validate";
export type TaskState = "authoring" | "waiting-decision" | "done" | "blocked";

export interface Material {
  source: string;
  stored: string;
  sha256: string;
  size: number;
}

export interface TaskFile {
  schema_version: 1;
  id: string;
  question_id?: string;
  created_at: string;
  scope: Scope;
  goal?: string;
  question_type?: string;
  /** The bound TaskFoundry question-type skillbank, copied into `skillbank/`. */
  skill?: { question_type: string; bundle_id: string; revision: string; root: string; sha256: string };
  materials: Material[];
  outline?: string;
  requirements: Record<string, unknown>;
  blind: { rounds: number; timeout_sec: number; threshold: number };
  state: TaskState;
  summary?: string;
  updated_at?: string;
  checkpoint?: Record<string, unknown>;
}

export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, path);
}

export function appendJsonl(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(value)}\n`);
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as T);
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

export function taskFile(task: string): TaskFile {
  const value = readJson<TaskFile>(join(task, "task.json"));
  if (value === undefined) throw new Error(`${task} is not a question task (no task.json)`);
  return value;
}

/** A flow task (inputs/, artifacts/ ...) rather than a batch task with task.json. */
export function isFlowTask(task: string): boolean {
  return !existsSync(join(task, "task.json")) && existsSync(join(task, "inputs"));
}

/** Refuse a directory that is neither kind of question task. */
export function requireTask(task: string): void {
  if (!existsSync(join(task, "task.json")) && !existsSync(join(task, "inputs"))) throw new Error(`${task} is not a question task (no inputs/ or task.json)`);
}

export function updateTask(task: string, change: Partial<TaskFile>): TaskFile {
  const next = { ...taskFile(task), ...change, updated_at: new Date().toISOString() };
  writeJson(join(task, "task.json"), next);
  return next;
}

export interface CreateTaskRequest {
  dir: string;
  id: string;
  question_id?: string;
  scope: Scope;
  goal?: string;
  question_type?: string;
  materials: string[];
  outline?: string;
  requirements?: Record<string, unknown>;
  blind?: Partial<TaskFile["blind"]>;
}

/** Create the task directory with its materials copied in; refuses to overwrite a task. */
export function createTask(request: CreateTaskRequest, defaults: { threshold: number }): TaskFile {
  const dir = resolve(request.dir);
  if (existsSync(join(dir, "task.json"))) throw new Error(`${dir} already holds a task`);
  for (const sub of ["materials", "design", "work", "package", "blind", "grading", "records"]) mkdirSync(join(dir, sub), { recursive: true });
  const materials: Material[] = request.materials.map((source, index) => {
    const path = resolve(source);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`material ${path} is not a readable file`);
    const stored = join("materials", `${String(index + 1).padStart(3, "0")}-${basename(path)}`);
    copyFileSync(path, join(dir, stored));
    return { source: path, stored, sha256: sha256File(path), size: statSync(path).size };
  });
  let outline: string | undefined;
  if (request.outline !== undefined) {
    outline = join("materials", `outline-${basename(request.outline)}`);
    copyFileSync(resolve(request.outline), join(dir, outline));
  }
  // A known question type binds its TaskFoundry skillbank into the task now (Stage01); otherwise bindSkill later.
  const skill = request.question_type !== undefined ? bindSkill(dir, request.question_type) : undefined;
  const value: TaskFile = {
    schema_version: 1,
    id: request.id,
    ...(request.question_id !== undefined && { question_id: request.question_id }),
    created_at: new Date().toISOString(),
    scope: request.scope,
    ...(request.goal !== undefined && { goal: request.goal }),
    ...(request.question_type !== undefined && { question_type: request.question_type }),
    ...(skill !== undefined && { skill }),
    materials,
    ...(outline !== undefined && { outline }),
    requirements: request.requirements ?? {},
    blind: { rounds: request.blind?.rounds ?? 3, timeout_sec: request.blind?.timeout_sec ?? 3600, threshold: request.blind?.threshold ?? defaults.threshold },
    state: "authoring",
  };
  writeJson(join(dir, "task.json"), value);
  return value;
}

// ── Harbor packages ─────────────────────────────────────────────────────────

export function packageDir(task: string, version: number): string {
  return join(task, "package", `v${version}`);
}

export function versions(task: string): number[] {
  const dir = join(task, "package");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((name) => /^v(\d+)$/.exec(name)?.[1]).filter((value): value is string => value !== undefined).map(Number).sort((a, b) => a - b);
}

export function frozenPath(task: string, version: number): string {
  return join(task, "package", `v${version}.frozen.json`);
}

export interface Frozen {
  version: number;
  digest: string;
  files: Record<string, string>;
  frozen_at: string;
  task_toml: Record<string, unknown>;
  /** The package directory, when it is not <task>/package/vN (a flow task's published package). */
  root?: string;
}

export function frozen(task: string, version: number): Frozen | undefined {
  return readJson<Frozen>(frozenPath(task, version));
}

/** Parse TOML with the host's Python (tomllib); the plugin carries no TOML parser. */
export function parseToml(path: string): Record<string, unknown> {
  const out = execFileSync("python3", ["-I", "-c", "import json,sys,tomllib;print(json.dumps(tomllib.load(open(sys.argv[1],'rb'))))", path], { encoding: "utf8" });
  return JSON.parse(out) as Record<string, unknown>;
}

function files(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`${relative(root, path)} is a symbolic link; packages hold regular files only`);
      if (stat.isDirectory()) walk(path);
      else out.push(relative(root, path));
    }
  };
  walk(root);
  return out;
}

export function manifest(root: string): { files: Record<string, string>; digest: string } {
  const listed = Object.fromEntries(files(root).map((path) => [path, sha256File(join(root, path))]));
  return { files: listed, digest: createHash("sha256").update(JSON.stringify(listed)).digest("hex") };
}

export interface PackageCheck {
  ok: boolean;
  version: number;
  problems: string[];
  warnings: string[];
  task_toml?: Record<string, unknown>;
}

const section = (toml: Record<string, unknown>, name: string) => (typeof toml[name] === "object" && toml[name] !== null ? (toml[name] as Record<string, unknown>) : undefined);

/** Structural checks of a Harbor 1.3 task package; the science is the agent's and the reviewers'. */
export function checkPackage(task: string, version: number): PackageCheck {
  const root = packageDir(task, version);
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(root)) return { ok: false, version, problems: [`${root} does not exist`], warnings };
  let toml: Record<string, unknown> | undefined;
  if (!existsSync(join(root, "task.toml"))) problems.push("task.toml is missing");
  else {
    try {
      toml = parseToml(join(root, "task.toml"));
    } catch (error) {
      problems.push(`task.toml does not parse: ${error instanceof Error ? error.message.split("\n").slice(-2).join(" ") : String(error)}`);
    }
  }
  if (toml !== undefined) {
    if (toml.schema_version !== "1.3") problems.push('schema_version must be "1.3"');
    if (typeof section(toml, "task")?.name !== "string") problems.push("[task].name is required");
    const environment = section(toml, "environment");
    const image = environment?.docker_image;
    if (typeof image !== "string" || !IMAGE_PATTERN.test(image)) problems.push("[environment].docker_image must be a digest reference repo@sha256:<64 hex>");
    if (environment?.workdir !== "/app") warnings.push('[environment].workdir is expected to be "/app"');
    for (const key of ["cpus", "memory_mb"]) if (typeof environment?.[key] !== "number") problems.push(`[environment].${key} is required`);
    const agent = section(toml, "agent");
    if (typeof agent?.timeout_sec !== "number" || agent.timeout_sec <= 0) problems.push("[agent].timeout_sec is required");
    const verifier = section(toml, "verifier");
    if (typeof verifier?.timeout_sec !== "number" || verifier.timeout_sec <= 0) problems.push("[verifier].timeout_sec is required");
    if (verifier?.environment_mode !== "separate") problems.push('[verifier].environment_mode must be "separate" (grading never runs in the solver\'s environment)');
    const artifacts = toml.artifacts;
    if (artifacts !== undefined && (!Array.isArray(artifacts) || artifacts.some((item) => typeof (item as Record<string, unknown>).source !== "string" || typeof (item as Record<string, unknown>).destination !== "string"))) {
      problems.push("artifacts must be a list of {source, destination}");
    }
  }
  const instruction = join(root, "instruction.md");
  if (!existsSync(instruction) || readFileSync(instruction, "utf8").trim() === "") problems.push("instruction.md is missing or empty");
  if (!existsSync(join(root, "tests", "test.sh"))) problems.push("tests/test.sh is missing");
  if (!existsSync(join(root, "environment")) || !statSync(join(root, "environment")).isDirectory()) problems.push("environment/ is missing");
  if (!existsSync(join(root, "solution", "solve.sh"))) warnings.push("solution/solve.sh is missing: the package cannot be calibrated with the reference solution");
  try {
    const listed = manifest(root).files;
    // Nothing the solver sees may be a copy of what only the grader sees.
    const hidden = new Map<string, string>();
    for (const [path, digest] of Object.entries(listed)) if (path.startsWith("tests/") || path.startsWith("solution/")) hidden.set(digest, path);
    for (const [path, digest] of Object.entries(listed)) {
      if (!(path.startsWith("environment/") || path === "instruction.md")) continue;
      const twin = hidden.get(digest);
      if (twin !== undefined && statSync(join(root, path)).size > 64) problems.push(`${path} is identical to ${twin}: the solver would see grader-only content`);
    }
    const size = Object.keys(listed).reduce((sum, path) => sum + statSync(join(root, path)).size, 0);
    if (size > 512 * 1024 * 1024) problems.push(`the package is ${Math.round(size / 1048576)} MiB; keep it under 512 MiB`);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  return { ok: problems.length === 0, version, problems, warnings, ...(toml !== undefined && { task_toml: toml }) };
}

/** Freeze a checked package: record its manifest and digest, and make its files read-only. */
export function freezePackage(task: string, version: number): Frozen {
  const existing = frozen(task, version);
  if (existing !== undefined) return existing;
  const check = checkPackage(task, version);
  if (!check.ok) throw new Error(`v${version} does not pass the package check: ${check.problems.join("; ")}`);
  const root = packageDir(task, version);
  const listed = manifest(root);
  for (const path of Object.keys(listed.files)) chmodSync(join(root, path), statSync(join(root, path)).mode & 0o555);
  const value: Frozen = { version, digest: listed.digest, files: listed.files, frozen_at: new Date().toISOString(), task_toml: check.task_toml ?? {} };
  writeJson(frozenPath(task, version), value);
  return value;
}

/** The frozen package, re-hashed: throws when a file changed after freezing. */
export function verifyFrozen(task: string, version: number): Frozen {
  const value = frozen(task, version);
  if (value === undefined) throw new Error(`v${version} is not frozen; freeze it before blind runs`);
  const now = manifest(packageDir(task, version));
  if (now.digest !== value.digest) throw new Error(`v${version} changed after it was frozen (digest ${now.digest} ≠ ${value.digest}); make a new version instead`);
  return value;
}

/** Start the next version as a writable copy of `from` (default: the latest). */
export function newVersion(task: string, from?: number): number {
  const existing = versions(task);
  const next = (existing.at(-1) ?? 0) + 1;
  const target = packageDir(task, next);
  if (from !== undefined || existing.length > 0) {
    const source = packageDir(task, from ?? existing.at(-1)!);
    cpSync(source, target, { recursive: true });
    for (const path of files(target)) chmodSync(join(target, path), statSync(join(target, path)).mode | 0o200);
  } else {
    for (const sub of ["environment", "tests", "solution"]) mkdirSync(join(target, sub), { recursive: true });
  }
  return next;
}

/** Reopen a frozen version for a repair within it: the freeze record is archived, files become writable again. */
export function reopenPackage(task: string, version: number, reason: string): Record<string, unknown> {
  const value = frozen(task, version);
  if (value === undefined) throw new Error(`v${version} is not frozen`);
  const archived = join(task, "package", `v${version}.frozen-${Date.now().toString(36)}.json`);
  writeJson(archived, { ...value, reopened_at: new Date().toISOString(), reason });
  renameSync(frozenPath(task, version), `${frozenPath(task, version)}.reopened`);
  const root = packageDir(task, version);
  for (const path of files(root)) chmodSync(join(root, path), statSync(join(root, path)).mode | 0o200);
  return { reopened: version, archived: relative(task, archived), previous_digest: value.digest };
}
