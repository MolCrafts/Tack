/**
 * Atomic writes and the `index.md` / knowledge document shape: YAML
 * frontmatter between `---` lines, then a markdown body. molab's readers can
 * meet a file mid-write, so every write goes to a temporary sibling first and
 * is renamed into place.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse, stringify } from "yaml";

let sequence = 0;

/** Write `text` to `path` through a temporary sibling and a rename. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${++sequence}.tmp`);
  writeFileSync(temp, text);
  renameSync(temp, path);
}

export function writeJsonAtomic(path: string, value: unknown): void {
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function appendText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, text);
}

/** A frontmatter document: the record and the body after it. */
export interface Doc {
  record: Record<string, unknown>;
  body: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export function parseDoc(text: string): Doc {
  const match = FRONTMATTER.exec(text);
  if (match === null) return { record: {}, body: text };
  const parsed: unknown = parse(match[1]!);
  const record = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  return { record, body: text.slice(match[0].length) };
}

export function readDoc(path: string): Doc | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  return parseDoc(text);
}

export function renderDoc(doc: Doc): string {
  const head = stringify(doc.record, { lineWidth: 0 }).trimEnd();
  const body = doc.body.replace(/^\n+/, "");
  return `---\n${head}\n---\n${body === "" ? "" : body.endsWith("\n") ? body : `${body}\n`}`;
}

export function writeDoc(path: string, doc: Doc): void {
  writeAtomic(path, renderDoc(doc));
}
