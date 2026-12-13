/**
 * Preconditions shared by the stages after Stage01: a ready input manifest, a
 * question config with a question type and a safe question id, a non-empty
 * skillbank snapshot, and (from Stage03 on) the finalized brief.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { FlowError, fileSha256 } from "./files.js";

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
  const config = readJsonFile(configPath);
  if (!isObject(config)) fail("question config must be a JSON object");
  const execution = (config as Obj).execution;
  if (!isObject(execution) || typeof execution.question_type !== "string") fail("question config has no question_type");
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

/** The skill digest: the legacy skillbank manifest when present, else the snapshot manifest, else null. */
export function skillDigest(task: string): string | null {
  for (const path of [join(task, "inputs", "skillbank-manifest.json"), join(task, "skillbank", "manifest.json")]) if (existsSync(path)) return fileSha256(path);
  return null;
}
