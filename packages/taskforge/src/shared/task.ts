/**
 * Files of a question task. A task is the flow's directory (spec
 * docs/specs/question-flow): Stage01 writes inputs/ and skillbank/, the stages
 * publish packages to artifacts/<question_id>/vN/problems, and Stage04's
 * execution service keeps its rounds under that revision's
 * trace/validation/service/. Beside them the plugin keeps decisions.jsonl
 * (decision requests and answers), records/ (harness session records) and
 * atif/ (exported trajectories).
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { writeAtomic } from "@tack/lab";

/** `repo@sha256:…`, or `repo:tag@sha256:…` where a registry is pulled from by tag. */
export const IMAGE_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?@sha256:[0-9a-f]{64}$/;

export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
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

/** Refuse a directory that is not a question task (no Stage01 inputs/). */
export function requireTask(task: string): void {
  if (!existsSync(join(task, "inputs"))) throw new Error(`${task} is not a question task (no inputs/; start one with taskforge_intake prepare)`);
}

/** The package a round runs: the published revision's problems/ directory and its digest. */
export interface Frozen {
  version: number;
  digest: string;
  task_toml: Record<string, unknown>;
  root: string;
}

/** Parse TOML with the host's Python (tomllib); the plugin carries no TOML parser. */
export function parseToml(path: string): Record<string, unknown> {
  const out = execFileSync("python3", ["-I", "-c", "import json,sys,tomllib;print(json.dumps(tomllib.load(open(sys.argv[1],'rb'))))", path], { encoding: "utf8" });
  return JSON.parse(out) as Record<string, unknown>;
}
