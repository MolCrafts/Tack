/** Receipt and review evidence, never a numerical grade. */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { FlowError, copySnapshot, listing } from "./files.js";
import { canonicalSha256 } from "./json.js";
import { isObject } from "./stage-inputs.js";

export const CLAIM = "impossibility_submitted";

export function argumentFiles(source: string) {
  if (!lstatSync(source).isDirectory()) throw new FlowError("missing collected submission directory");
  const files = listing(source).filter((f) => ["submission.json", "impossibility.md"].includes(f.path) || f.path.startsWith("evidence/"));
  if (!files.some((f) => f.path === "submission.json") || !files.some((f) => f.path === "impossibility.md")) throw new FlowError("missing declaration or proof");
  if (files.length > 66 || files.reduce((size,f) => size + f.size,0) > 1048576) throw new FlowError("argument exceeds the evidence budget");
  const declaration = JSON.parse(readFileSync(join(source, "submission.json"), "utf8")) as unknown;
  const text = new TextDecoder("utf8", { fatal: true }).decode(readFileSync(join(source, "impossibility.md")));
  if (!isObject(declaration) || declaration.type !== "impossibility" || !text.trim()) throw new FlowError("invalid impossibility declaration or empty argument");
  if (existsSync(join(source, "evidence")) && !lstatSync(join(source, "evidence")).isDirectory()) throw new FlowError("invalid evidence directory");
  return files;
}

export function collectArgument(task: string, submission: unknown, target: string) {
  if (typeof submission !== "string" || isAbsolute(submission) || submission.split(sep).some((part) => !part || part === "." || part === "..")) {
    throw new FlowError("claim requires a collected task-relative submission");
  }
  let source = task;
  for (const part of submission.split(sep)) {
    source = join(source, part);
    if (!lstatSync(source).isDirectory()) throw new FlowError("invalid submission path");
  }
  const files = argumentFiles(source);
  const temporary = target + ".pending";
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(temporary);
  try {
    for (const item of files) copySnapshot(join(source, item.path), join(temporary, item.path));
    if (canonicalSha256(listing(temporary)) !== canonicalSha256(files)) throw new FlowError("claim changed during collection");
    if (existsSync(target)) throw new FlowError("claim already collected");
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return { status: CLAIM, argument_path: relative(task,join(target,"impossibility.md")),
    evidence_dir: existsSync(join(target,"evidence")) ? relative(task,join(target,"evidence")) : null, files };
}
