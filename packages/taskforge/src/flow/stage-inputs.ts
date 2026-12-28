/**
 * Preconditions shared by the stages after Stage01: a ready input manifest, a
 * question config with a question type and a safe question id, a non-empty
 * skillbank snapshot, and (from Stage03 on) the finalized brief.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalSha256 } from "./json.js";
import { FlowError, fileSha256, listing } from "./files.js";

export type Obj = Record<string, unknown>;
export const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (message: string): never => {
  throw new FlowError(message);
};
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fail(`invalid JSON: ${path}`);
  }
}

function regularFile(path: string): boolean {
  return existsSync(path) && !lstatSync(path).isSymbolicLink() && lstatSync(path).isFile();
}

function hasRegularFile(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isFile() || (entry.isDirectory() && hasRegularFile(join(dir, entry.name))));
}

export interface ReadyTask {
  task: string;
  manifest: Obj;
  config: Obj;
  questionType: string;
  questionId: string;
}

/** The task directory, checked ready by Stage01. */
export function readyTask(taskDir: string): ReadyTask {
  const task = resolve(taskDir);
  if (!existsSync(task) || lstatSync(taskDir).isSymbolicLink() || !statSync(task).isDirectory()) fail(`task directory is missing or invalid: ${task}`);
  const manifestPath = join(task, "inputs", "input-manifest.json");
  if (!regularFile(manifestPath)) fail(`input manifest must be an existing regular file: ${manifestPath}`);
  const manifest = readJsonFile(manifestPath);
  if (!isObject(manifest) || manifest.status !== "ready") fail("Stage 01 input manifest must have status=ready");
  const configPath = join(task, "inputs", "question-config.json");
  if (!regularFile(configPath)) fail(`question config must be an existing regular file: ${configPath}`);
  const hashes = (manifest as Obj).file_sha256;
  if (isObject(hashes) && hashes.question_config !== undefined && hashes.question_config !== fileSha256(configPath)) {
    throw new FlowError("question config changed after intake");
  }
  const config = readJsonFile(configPath);
  if (!isObject(config)) fail("question config must be a JSON object");
  const execution = (config as Obj).execution;
  if (!isObject(execution) || typeof execution.question_type !== "string") fail("question config has no question_type");
  verifySkillbank(task, config as Obj);
  const questionId = (config as Obj).question_id ?? (manifest as Obj).question_id;
  if (typeof questionId !== "string" || !SAFE_ID.test(questionId)) fail("question_id is not a safe path component");
  const skill = join(task, "skillbank");
  if (!existsSync(skill) || lstatSync(skill).isSymbolicLink() || !lstatSync(skill).isDirectory()) fail("the Stage 01 Skill snapshot directory is missing");
  if (!hasRegularFile(skill)) fail("the Stage 01 Skill snapshot is empty");
  return { task, manifest: manifest as Obj, config: config as Obj, questionType: (execution as Obj).question_type as string, questionId: questionId as string };
}

/** The finalized brief files of Stage02. */
export function briefFiles(task: string): { json: string; markdown: string } {
  const json = join(task, "inputs", "brief", "QuestionDesignBrief.json");
  const markdown = join(task, "inputs", "brief", "QuestionDesignBrief.md");
  for (const path of [json, markdown]) if (!regularFile(path)) fail(`${path.split("/").pop()!} must be an existing regular file: ${path}`);
  return { json, markdown };
}

/** The digest of the task's skillbank snapshot, null without one. */
export function skillDigest(task: string): string | null {
  const manifest = join(task, "skillbank", "manifest.json");
  return existsSync(manifest) ? fileSha256(manifest) : null;
}

/** Verify every stored file, including versioned bundles, on resume and publication. */
export function verifySkillbank(task: string, config: Obj): void {
  const binding = config.skillbank;
  if (binding === undefined) return; // tasks predating Stage01 snapshots
  const path = join(task, "skillbank", "manifest.json");
  if (!isObject(binding) || !regularFile(path) || binding.sha256 !== fileSha256(path)) throw new FlowError("skillbank manifest changed");
  const manifest = readJsonFile(path);
  if (!isObject(manifest) || !Array.isArray(manifest.entries) || !manifest.entries.length) throw new FlowError("invalid skillbank snapshot");
  const ids = new Set<string>();
  const children = new Set(readdirSync(join(task, "skillbank")));
  children.delete("manifest.json");
  for (const entry of manifest.entries as unknown[]) {
    if (!isObject(entry) || typeof entry.stored !== "string" || !/^skillbank\/\d+-[^/]+$/u.test(entry.stored)) throw new FlowError("invalid skillbank path");
    if (!children.delete(entry.stored.slice("skillbank/".length))) throw new FlowError("missing or duplicate skillbank binding");
    const root = join(task, entry.stored);
    const files = listing(root);
    if (canonicalSha256(files) !== canonicalSha256(entry.files)) throw new FlowError("skillbank snapshot changed");
    const bundleFile = join(root, "MANIFEST.json");
    if (!existsSync(bundleFile)) continue;
    const bundle = readJsonFile(bundleFile);
    if (!isObject(bundle) || bundle.schema_version !== 1 || typeof bundle.bundle_id !== "string" || !bundle.bundle_id ||
        ids.has(bundle.bundle_id) || typeof bundle.revision !== "string" || !/^v[1-9]\d*$/.test(bundle.revision) ||
        bundle.question_type !== (config.execution as Obj).question_type || !Array.isArray(bundle.files)) {
      throw new FlowError("invalid skillbank revision or question type");
    }
    ids.add(bundle.bundle_id);
    const expected = new Map(files.filter((f) => f.path !== "MANIFEST.json").map((f) => [f.path, f.sha256]));
    const references: unknown[] = [bundle.entrypoint];
    for (const section of [bundle.common, bundle.review]) if (Array.isArray(section)) references.push(...section);
    if (isObject(bundle.stages)) for (const stage of Object.values(bundle.stages)) {
      if (!isObject(stage)) throw new FlowError("invalid skill stage");
      if (Array.isArray(stage.guidance)) references.push(...stage.guidance);
      if (stage.questions !== undefined) references.push(stage.questions);
    }
    if (references.some((item) => typeof item !== "string" || !expected.has(item))) throw new FlowError("skill references an unbound file");
    for (const file of bundle.files as unknown[]) {
      if (!isObject(file) || typeof file.path !== "string" || typeof file.sha256 !== "string" ||
          expected.get(file.path) !== file.sha256) throw new FlowError("invalid skill file digest");
      expected.delete(file.path);
    }
    if (expected.size) throw new FlowError("unlisted skill files");
  }
  if (children.size) throw new FlowError("unbound skillbank entries");
}
