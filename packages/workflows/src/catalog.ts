/**
 * Saved workflows: files a person keeps next to the code, in the Claude Code
 * dynamic-workflow format (`export const meta = {...}` followed by a plain
 * JavaScript body), found by name.
 *
 * Search order, first name wins: `<cwd>/.tack/workflows`, `<cwd>/.claude/workflows`,
 * then the workflows this package ships. A Grok `.grok/workflows/*.rhai` loop
 * is listed but not runnable: DSH's engine runs JavaScript, so a Rhai loop is
 * translated once into a `.tack/workflows/*.js` file (see `workflows/auto-iterate.js`
 * for the oracle and performance loops translated that way).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export interface WorkflowPhase {
  title: string;
  detail?: string;
  provider?: string;
  model?: string;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: WorkflowPhase[];
}

export type WorkflowOrigin = "tack" | "claude" | "grok" | "bundled";

/** One saved workflow as listed. `meta` and `body` are absent when the file cannot run. */
export interface SavedWorkflow {
  name: string;
  origin: WorkflowOrigin;
  path: string;
  meta?: WorkflowMeta;
  body?: string;
  /** Why the file cannot run as it is. */
  problem?: string;
}

/** This package's own workflows (`workflows/`, next to `lib/` and `src/`). */
export const BUNDLED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "workflows");

const SOURCES: readonly { origin: WorkflowOrigin; dir: (cwd: string) => string; ext: string }[] = [
  { origin: "tack", dir: (cwd) => join(cwd, ".tack", "workflows"), ext: ".js" },
  { origin: "claude", dir: (cwd) => join(cwd, ".claude", "workflows"), ext: ".js" },
  { origin: "bundled", dir: () => BUNDLED_DIR, ext: ".js" },
  { origin: "grok", dir: (cwd) => join(cwd, ".grok", "workflows"), ext: ".rhai" },
];

const META_HEAD = /^\s*(?:(?:\/\/[^\n]*\n)|(?:\/\*[\s\S]*?\*\/)|\s)*export\s+const\s+meta\s*=\s*/;

/** The end index (exclusive) of the balanced `{...}` literal starting at `start`, skipping strings and comments. */
function literalEnd(source: string, start: number): number {
  if (source[start] !== "{") throw new Error("`export const meta =` must be followed by an object literal");
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index]!;
    if (char === "'" || char === '"' || char === "`") {
      for (index++; index < source.length && source[index] !== char; index++) if (source[index] === "\\") index++;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index);
      if (index === -1) break;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      index = source.indexOf("*/", index + 2) + 1;
      if (index === 0) break;
      continue;
    }
    if (char === "{") depth++;
    if (char === "}" && --depth === 0) return index + 1;
  }
  throw new Error("the meta object literal is not closed");
}

function checkMeta(value: unknown): WorkflowMeta {
  if (typeof value !== "object" || value === null) throw new Error("meta must be an object");
  const meta = value as Record<string, unknown>;
  if (typeof meta.name !== "string" || meta.name.trim() === "") throw new Error("meta.name must be a non-empty string");
  if (typeof meta.description !== "string" || meta.description.trim() === "") throw new Error("meta.description must be a non-empty string");
  if (meta.whenToUse !== undefined && typeof meta.whenToUse !== "string") throw new Error("meta.whenToUse must be a string");
  if (meta.phases !== undefined) {
    if (!Array.isArray(meta.phases)) throw new Error("meta.phases must be an array");
    for (const phase of meta.phases) {
      if (typeof phase !== "object" || phase === null || typeof (phase as { title?: unknown }).title !== "string") throw new Error("each meta.phases entry needs a string title");
    }
  }
  // A JSON round trip keeps exactly the data the engine accepts.
  return JSON.parse(JSON.stringify(meta)) as WorkflowMeta;
}

/**
 * Split a Claude-format workflow file into its meta block and body. The meta
 * is a pure literal (no variables or calls): it is evaluated alone, in an
 * empty context with a short timeout, never together with the body.
 */
export function parseWorkflowSource(source: string): { meta: WorkflowMeta; body: string } {
  const head = META_HEAD.exec(source);
  if (head === null) throw new Error("a workflow file starts with `export const meta = {...}`");
  const start = head[0].length;
  const end = literalEnd(source, start);
  const literal = source.slice(start, end);
  const value: unknown = vm.runInNewContext(`(${literal})`, Object.create(null), { timeout: 100 });
  const body = source.slice(end).replace(/^\s*;/, "");
  if (body.trim() === "") throw new Error("the workflow body is empty");
  return { meta: checkMeta(value), body };
}

function load(origin: WorkflowOrigin, path: string): SavedWorkflow {
  const fallback = basename(path, extname(path));
  if (origin === "grok") {
    return { name: fallback, origin, path, problem: "A Grok Rhai loop; translate it once into .tack/workflows/<name>.js (DSH's engine runs JavaScript)." };
  }
  try {
    const { meta, body } = parseWorkflowSource(readFileSync(path, "utf8"));
    return { name: meta.name, origin, path, meta, body };
  } catch (error) {
    return { name: fallback, origin, path, problem: error instanceof Error ? error.message : String(error) };
  }
}

function files(dir: string, ext: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.endsWith(ext) && !entry.startsWith("_"))
    .sort()
    .map((entry) => join(dir, entry))
    .filter((path) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
}

/** Every saved workflow visible from `cwd`, first name wins; shadowed duplicates are dropped. */
export function listWorkflows(cwd: string): SavedWorkflow[] {
  const seen = new Set<string>();
  const out: SavedWorkflow[] = [];
  for (const source of SOURCES) {
    for (const path of files(source.dir(cwd), source.ext)) {
      const workflow = load(source.origin, path);
      if (seen.has(workflow.name)) continue;
      seen.add(workflow.name);
      out.push(workflow);
    }
  }
  return out;
}

/** The runnable workflow named `name`, or an error that lists what exists. */
export function findWorkflow(cwd: string, name: string): SavedWorkflow & { meta: WorkflowMeta; body: string } {
  const all = listWorkflows(cwd);
  const found = all.find((workflow) => workflow.name === name);
  if (found === undefined) {
    const names = all.filter((workflow) => workflow.problem === undefined).map((workflow) => workflow.name);
    throw new Error(`no saved workflow "${name}" from ${cwd}; available: ${names.length === 0 ? "none" : names.join(", ")}`);
  }
  if (found.problem !== undefined || found.meta === undefined || found.body === undefined) throw new Error(`workflow "${name}" (${found.path}) cannot run: ${found.problem ?? "unreadable"}`);
  return found as SavedWorkflow & { meta: WorkflowMeta; body: string };
}
