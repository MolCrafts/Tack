/**
 * Progressive Plans: a molab `Plan` knowledge document (question, scope,
 * constraints) that grows by appended segments instead of being rewritten.
 *
 * The first segment is the body the Plan was created with. Each later
 * segment starts with a marker comment carrying its provenance, then a
 * `## <title>` heading:
 *
 *     <!-- tack:plan-segment n=2 at=2026-12-18T10:00:00.000Z by=claude-code session=session-… -->
 *     ## Phase III: moves
 *
 * molab renders the comment as nothing, so the document reads as one plan.
 * Appending never touches an earlier segment; the sources of a new segment
 * join the trailing relations block. A writer names the revision it read
 * (`base`), and a write over a newer revision is refused with the current
 * Plan, so two agents never overwrite each other.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Doc, parseDoc, peekRecord, renderDoc, writeAtomic } from "./files.js";
import { slugify } from "./protocol.js";
import { type Relation, splitRelations, withRelations } from "./relations.js";

/** An error a caller can act on: `bad-request`, `not-found` or `conflict` (with the current Plan). */
export class PlanError extends Error {
  constructor(readonly code: "bad-request" | "not-found" | "conflict", message: string, readonly current?: PlanView) {
    super(message);
    this.name = "PlanError";
  }
}

export interface PlanSegment {
  /** 1 for the body the Plan was created with, then 2, 3, … in append order. */
  n: number;
  /** The first heading of the segment, or "" when it has none. */
  title: string;
  /** The segment's Markdown, marker excluded. */
  body: string;
  at?: string;
  by?: string;
  session?: string;
}

export interface PlanSummary {
  name: string;
  /** Workspace-relative path of the document. */
  path: string;
  /** Workspace-relative folder hosting it ("." for the workspace). */
  host: string;
  createdBy: string;
  createdAt: string;
  segments: number;
  /** Pass back as `base` to append to exactly this text. */
  revision: string;
  /** Why its text cannot be read, when it cannot: only the name of the file is known then. */
  problem?: string;
}

export interface PlanView extends PlanSummary {
  segmentList: PlanSegment[];
  sources: Relation[];
}

export interface PlanLocator {
  /** Workspace-relative folder: ".", `projects/<p>`, `projects/<p>/experiments/<e>`, …; default ".". */
  host?: string;
  name: string;
}

export interface PlanCreate extends PlanLocator {
  body: string;
  /** At least one: workspace-relative paths (documents are cited), `molab:` refs, URLs or DOIs. */
  sources: readonly string[];
  createdBy: string;
  tags?: string[];
}

export interface PlanAppend extends PlanLocator {
  title: string;
  body: string;
  sources?: readonly string[];
  createdBy: string;
  session?: string;
  /** The revision the writer read; omitted, the append goes on top of whatever is there. */
  base?: string;
}

const MARKER = /^<!-- tack:plan-segment n=(\d+)((?: [a-z]+=[^\s>]+)*) -->[ \t]*$/gmu;
const HOST_KINDS = ["workspace.root", "workspace.project", "workspace.experiment", "workspace.run"];

const revisionOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const toPosix = (path: string): string => path.split(sep).join("/");

/** The folder a host path names, refused unless it is the workspace or one of its entities. */
function hostDir(root: string, host: string | undefined): { dir: string; host: string } {
  const raw = (host ?? ".").trim() || ".";
  if (isAbsolute(raw) || raw.startsWith("molab:")) throw new PlanError("bad-request", `host must be a folder relative to the workspace root, not ${raw}`);
  const dir = resolve(root, raw);
  const rel = relative(root, dir);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new PlanError("bad-request", `host ${raw} is outside the workspace`);
  const type = peekRecord(join(dir, "index.md"))?.type;
  if (typeof type !== "string" || !HOST_KINDS.includes(type)) throw new PlanError("not-found", `${raw} is not a workspace, project, experiment or run folder`);
  return { dir, host: toPosix(rel) || "." };
}

/**
 * The host a working directory sits in: the deepest workspace entity
 * (run, experiment, project) containing `cwd`, else the workspace itself.
 */
export function defaultPlanHost(root: string, cwd: string): string {
  let current = resolve(cwd);
  const top = resolve(root);
  while (current === top || current.startsWith(`${top}${sep}`)) {
    const type = peekRecord(join(current, "index.md"))?.type;
    if (typeof type === "string" && HOST_KINDS.includes(type)) return toPosix(relative(top, current)) || ".";
    if (current === top) break;
    current = dirname(current);
  }
  return ".";
}

function planPath(root: string, locator: PlanLocator): { path: string; host: string; slug: string } {
  const name = locator.name.trim();
  if (name === "") throw new PlanError("bad-request", "a Plan needs a name");
  const slug = slugify(name, 120, true);
  if (slug === "") throw new PlanError("bad-request", `${name} gives no file name`);
  const { dir, host } = hostDir(root, locator.host);
  return { path: join(dir, "knowledges", `${slug}.md`), host, slug };
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(/ ([a-z]+)=([^\s>]+)/gu)) attrs[match[1]!] = match[2]!;
  return attrs;
}

const firstHeading = (body: string): string => /^#{1,6}[ \t]+(.+?)[ \t#]*$/mu.exec(body)?.[1]?.trim() ?? "";

/** Split a Plan's narrative into segments. */
export function planSegments(narrative: string): PlanSegment[] {
  const marks = [...narrative.matchAll(MARKER)];
  const first = narrative.slice(0, marks[0]?.index ?? narrative.length).trim();
  const segments: PlanSegment[] = [{ n: 1, title: firstHeading(first), body: first }];
  marks.forEach((mark, i) => {
    const start = mark.index + mark[0].length;
    const body = narrative.slice(start, marks[i + 1]?.index ?? narrative.length).trim();
    const attrs = parseAttrs(mark[2] ?? "");
    segments.push({
      n: segments.length + 1, title: firstHeading(body), body,
      ...(attrs.at !== undefined && { at: attrs.at }), ...(attrs.by !== undefined && { by: decodeURIComponent(attrs.by) }),
      ...(attrs.session !== undefined && { session: attrs.session }),
    });
  });
  return segments;
}

/** A Plan's file parsed; one that is no YAML document says so, with its place. */
function docOf(root: string, path: string, text: string): Doc {
  try {
    return parseDoc(text);
  } catch (error) {
    throw new PlanError("bad-request", `the frontmatter of ${toPosix(relative(root, path))} cannot be read; repair the file: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function view(root: string, path: string, text: string): PlanView {
  const doc = docOf(root, path, text);
  const { narrative, links } = splitRelations(doc.body);
  const segmentList = planSegments(narrative);
  const host = toPosix(relative(root, dirname(dirname(path)))) || ".";
  return {
    name: String(doc.record.name ?? basename(path, ".md")), path: toPosix(relative(root, path)), host,
    createdBy: String(doc.record.created_by ?? ""), createdAt: String(doc.record.created_at ?? ""),
    segments: segmentList.length, revision: revisionOf(text), segmentList, sources: links,
  };
}

const isPlan = (doc: Doc): boolean => doc.record.class === "Plan";

/** One file of a `knowledges` folder for the list. A broken one that calls itself a Plan is listed with what is wrong, and hides no other. */
function summaryOf(root: string, path: string): PlanSummary | undefined {
  const text = readFileSync(path, "utf8");
  try {
    if (!isPlan(docOf(root, path, text))) return undefined;
    const { segmentList: _segments, sources: _sources, ...summary } = view(root, path, text);
    return summary;
  } catch (error) {
    if (!(error instanceof PlanError) || !/^class:\s*["']?Plan\b/mu.test(text)) return undefined;
    return { name: basename(path, ".md"), path: toPosix(relative(root, path)), host: toPosix(relative(root, dirname(dirname(path)))) || ".", createdBy: "", createdAt: "", segments: 0, revision: revisionOf(text), problem: error.message };
  }
}

/** Read the Plan `name` under `host`. */
export function readPlan(root: string, locator: PlanLocator): PlanView {
  const { path } = planPath(root, locator);
  if (!existsSync(path)) throw new PlanError("not-found", `no Plan ${locator.name} under ${locator.host ?? "."}`);
  const text = readFileSync(path, "utf8");
  if (!isPlan(docOf(root, path, text))) throw new PlanError("bad-request", `${toPosix(relative(root, path))} is a knowledge document, but not a Plan`);
  return view(root, path, text);
}

/** Every Plan in the workspace tree, by path. Skips dot folders and attempt records. */
export function listPlans(root: string): PlanSummary[] {
  const found: PlanSummary[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 8) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      if (name.startsWith(".") || ["executions", "assets", "work", "node_modules"].includes(name)) continue;
      const path = join(dir, name);
      if (name === "knowledges") {
        for (const file of readdirSync(path).sort()) {
          const summary = file.endsWith(".md") ? summaryOf(root, join(path, file)) : undefined;
          if (summary !== undefined) found.push(summary);
        }
      } else if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) walk(path, depth + 1);
    }
  };
  walk(resolve(root), 0);
  return found;
}

/** Turn sources into relations, with document targets relative to the Plan's folder. */
function relationsOf(root: string, planFile: string, sources: readonly string[]): Relation[] {
  const relations: Relation[] = [];
  for (const raw of sources) {
    const item = raw.trim();
    if (item === "") continue;
    if (/^(molab:|https?:\/\/|doi:|10\.\d{4,}\/)/u.test(item)) {
      const label = item.startsWith("molab:") ? item.slice(item.lastIndexOf("/") + 1) : item;
      relations.push({ role: "derived_from", label: label.replace(/[[\]]/gu, ""), target: item.startsWith("10.") ? `https://doi.org/${item}` : item });
      continue;
    }
    const target = resolve(root, item);
    const rel = relative(root, target);
    if (isAbsolute(item) || rel.startsWith("..")) throw new PlanError("bad-request", `source ${item} is outside the workspace`);
    if (!existsSync(target)) throw new PlanError("bad-request", `source ${item} does not exist in the workspace`);
    const link = toPosix(relative(dirname(planFile), target));
    const document = /(^|\/)knowledges\/[^/]+\.(md|html)$/u.test(toPosix(rel));
    relations.push({ role: document ? "cites" : "derived_from", label: basename(target), target: link });
  }
  return relations;
}

function mergeRelations(existing: readonly Relation[], added: readonly Relation[]): Relation[] {
  const merged = [...existing];
  for (const relation of added) if (!merged.some((item) => item.target === relation.target && item.role === relation.role)) merged.push(relation);
  return merged;
}

/** Hold a cross-process lock on one Plan file while `run` reads and writes it. */
function locked<T>(path: string, run: () => T): T {
  const dir = join(tmpdir(), "tack-lab-locks");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, `${createHash("sha256").update(resolve(path)).digest("hex").slice(0, 24)}.lock`);
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 30_000) rmSync(lock, { force: true });
      else if (Date.now() > deadline) throw new PlanError("conflict", `the Plan ${basename(path)} is being written by another writer; try again`);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return run();
  } finally {
    rmSync(lock, { force: true });
  }
}

const checkText = (body: string, what: string): string => {
  if (body.trim() === "") throw new PlanError("bad-request", `${what} is empty`);
  if (/<!-- tack:plan-segment/u.test(body)) throw new PlanError("bad-request", `${what} must not contain a tack:plan-segment marker`);
  if (splitRelations(body.trimEnd()).links.length > 0) throw new PlanError("bad-request", `${what} must not end in a relations list; pass sources instead`);
  return body.trim();
};

/** Write a new Plan. Refused when one with that name is already there: append to it instead. */
export function createPlan(root: string, input: PlanCreate): PlanView {
  const { path } = planPath(root, input);
  const body = checkText(input.body, "the Plan body");
  return locked(path, () => {
    if (existsSync(path)) throw new PlanError("conflict", `${toPosix(relative(root, path))} already exists; append to it`, readPlanAt(root, path));
    const relations = relationsOf(root, path, input.sources);
    if (relations.length === 0) throw new PlanError("bad-request", "a Plan cites at least one source (a goal, spec, observation, run or URL)");
    const record = { class: "Plan", name: input.name.trim(), created_by: input.createdBy, created_at: new Date().toISOString(), ...(input.tags?.length ? { tags: input.tags } : {}) };
    const text = renderDoc({ record, body: withRelations(`${body}\n`, relations) });
    writeAtomic(path, text);
    return view(root, path, text);
  });
}

function readPlanAt(root: string, path: string): PlanView {
  return view(root, path, readFileSync(path, "utf8"));
}

const attr = (value: string): string => encodeURIComponent(value).replace(/%2F/gu, "/").replace(/%3A/gu, ":");

/** Append one segment. Earlier segments and the frontmatter stay byte for byte. */
export function appendPlan(root: string, input: PlanAppend): PlanView {
  const { path } = planPath(root, input);
  const title = input.title.trim().replace(/\s+/gu, " ");
  if (title === "") throw new PlanError("bad-request", "a segment needs a title");
  const body = checkText(input.body, "the segment body").replace(/^#{1,6}[ \t]+.*\n+/u, (line) => (firstHeading(line) === title ? "" : line));
  return locked(path, () => {
    if (!existsSync(path)) throw new PlanError("not-found", `no Plan ${input.name} under ${input.host ?? "."}; create it first`);
    const text = readFileSync(path, "utf8");
    if (!isPlan(docOf(root, path, text))) throw new PlanError("bad-request", `${toPosix(relative(root, path))} is not a Plan`);
    const current = view(root, path, text);
    if (input.base !== undefined && input.base !== current.revision)
      throw new PlanError("conflict", `the Plan changed since revision ${input.base} (now ${current.revision}, ${current.segments} segments); read it and append again`, current);
    const head = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/u.exec(text)?.[0] ?? "";
    const { narrative, links } = splitRelations(text.slice(head.length));
    const session = input.session !== undefined && /^[\w.:-]+$/u.test(input.session) ? ` session=${input.session}` : "";
    const marker = `<!-- tack:plan-segment n=${current.segments + 1} at=${new Date().toISOString()} by=${attr(input.createdBy)}${session} -->`;
    const next = `${narrative.trimEnd()}\n\n${marker}\n## ${title}\n\n${body === "" ? "" : `${body}\n`}`;
    const relations = mergeRelations(links, relationsOf(root, path, input.sources ?? []));
    const written = `${head}${head.endsWith("\n") ? "" : "\n"}${withRelations(next, relations)}`;
    writeAtomic(path, written);
    return view(root, path, written);
  });
}
