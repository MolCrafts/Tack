/**
 * Content hashing of bundle trees (§6.3), shared by both paper plugins.
 *
 * A selector names either one file (`instruction.md`) or a whole subtree
 * (`environment/**`). The digest is the sha256 of the sorted lines
 * `<relative path>\0<file sha256>\n` over every selected regular file, so a
 * rename, an added file or a one-byte edit each change it. Symbolic links and
 * hard links (a regular file with more than one link) are rejected: a hash
 * must describe bytes the bundle owns.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { PaperCoreError } from "./errors.js";
import { sha256File, sha256Hex } from "./util.js";

export interface HashedFile {
  /** Path relative to the root, `/`-separated. */
  path: string;
  sha256: string;
}

export interface TreeHash {
  /** `sha256:<hex>` over the file lines. */
  hash: string;
  files: HashedFile[];
}

export interface TreeHashOptions {
  /** Relative paths (or path prefixes ending in `/`) to leave out. */
  exclude?: readonly string[];
}

function toPosix(path: string): string {
  return path.split(sep).join(posix.sep);
}

function rejectLink(root: string, absolute: string): never {
  throw new PaperCoreError("LINK_REJECTED", `${toPosix(relative(root, absolute))} is a link; bundles must hold regular files only`, { path: absolute });
}

function excluded(path: string, exclude: readonly string[]): boolean {
  return exclude.some((item) => (item.endsWith("/") ? path.startsWith(item) : path === item));
}

function walk(root: string, absolute: string, out: HashedFile[], exclude: readonly string[]): void {
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isSymbolicLink()) rejectLink(root, absolute);
  if (stat.isDirectory()) {
    for (const name of readdirSync(absolute).sort()) walk(root, join(absolute, name), out, exclude);
    return;
  }
  if (!stat.isFile()) return;
  if (stat.nlink > 1) rejectLink(root, absolute);
  const path = toPosix(relative(root, absolute));
  if (excluded(path, exclude)) return;
  out.push({ path, sha256: sha256File(absolute) });
}

/** The files a selector list names under `root`, with their hashes. Missing selectors contribute nothing. */
export function listTree(root: string, selectors: readonly string[], options: TreeHashOptions = {}): HashedFile[] {
  const files: HashedFile[] = [];
  for (const selector of selectors) {
    const subtree = selector.endsWith("/**");
    const target = subtree ? selector.slice(0, -3) : selector;
    if (target.startsWith("/") || target.split("/").includes("..")) {
      throw new PaperCoreError("INVALID_INPUT", `selector ${selector} must stay inside the root`);
    }
    const absolute = join(root, target);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink()) rejectLink(root, absolute);
    if (!subtree && stat.isDirectory()) throw new PaperCoreError("INVALID_INPUT", `selector ${selector} names a directory; use ${selector}/**`);
    walk(root, absolute, files, options.exclude ?? []);
  }
  const unique = new Map(files.map((file) => [file.path, file]));
  return [...unique.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Hash the files a selector list names under `root` (see the module comment for the rule). */
export function hashTree(root: string, selectors: readonly string[], options: TreeHashOptions = {}): TreeHash {
  const files = listTree(root, selectors, options);
  const lines = files.map((file) => `${file.path}\0${file.sha256}\n`).join("");
  return { hash: `sha256:${sha256Hex(lines)}`, files };
}
