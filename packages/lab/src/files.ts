/**
 * Atomic writes and the `index.md` / knowledge document shape: YAML
 * frontmatter between `---` lines, then a markdown body. molab's readers can
 * meet a file mid-write, so every write goes to a temporary sibling first and
 * is renamed into place.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse, stringify } from "yaml";

let sequence = 0;

/** Write `text` to `path` through a temporary sibling and a rename. `mode` is the file's permissions (default: the umask's). */
export function writeAtomic(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${++sequence}.tmp`);
  writeFileSync(temp, text, { mode });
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

/**
 * Read a JSON state file its owner rewrites whole. A missing file is
 * undefined. One that cannot be read, does not parse or is not `valid` is also
 * undefined, but first moved aside to `<path>.bad` (`.bad-2`, … when taken) and
 * reported to `warn`, so that the owner's next write never replaces what may
 * still be repaired. Throws only when it cannot be moved aside either.
 */
export function readState<T>(path: string, warn: (message: string) => void, valid: (value: unknown) => boolean = () => true): T | undefined {
  let why: string;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (valid(value)) return value as T;
    why = "it does not have the expected shape";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    why = error instanceof Error ? error.message : String(error);
  }
  let aside = `${path}.bad`;
  for (let n = 2; existsSync(aside); n++) aside = `${path}.bad-${n}`;
  renameSync(path, aside);
  warn(`cannot use ${path} (${why}); it is kept as ${aside}, and a new one is started`);
  return undefined;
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

/** Read a document; a missing file is undefined. Frontmatter that is no YAML throws, with the path: a writer must not take the file for an empty one. */
export function readDoc(path: string): Doc | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    return parseDoc(text);
  } catch (error) {
    throw new Error(`cannot read the frontmatter of ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** A document's record while looking around: one broken file must not hide its neighbours, so it reads as undefined. */
export function peekRecord(path: string): Record<string, unknown> | undefined {
  try {
    return readDoc(path)?.record;
  } catch {
    return undefined;
  }
}

export function renderDoc(doc: Doc): string {
  const head = stringify(doc.record, { lineWidth: 0 }).trimEnd();
  const body = doc.body.replace(/^\n+/, "");
  return `---\n${head}\n---\n${body === "" ? "" : body.endsWith("\n") ? body : `${body}\n`}`;
}

export function writeDoc(path: string, doc: Doc): void {
  writeAtomic(path, renderDoc(doc));
}
