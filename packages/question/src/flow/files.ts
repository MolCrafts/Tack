/**
 * File snapshots of the flow: copies that keep modification times and modes,
 * file listings (path, size, sha256) ordered by path segments, and the
 * refusal of symbolic links anywhere in an input tree.
 */
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { sha256Hex } from "./json.js";

export class FlowError extends Error {}

export interface FileEntry {
  path: string;
  size: number;
  sha256: string;
}

/** `~` expanded, made absolute, symbolic links resolved (as far as the path exists). */
export function resolveInput(path: string): string {
  const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const absolute = resolve(expanded);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

/** Compare two POSIX relative paths segment by segment. */
export function bySegments(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  }
  return left.length - right.length;
}

export function fileSha256(path: string): string {
  return sha256Hex(readFileSync(path));
}

/** Refuse a symbolic link at or below *path*. */
export function refuseLinks(path: string): void {
  if (lstatSync(path).isSymbolicLink()) throw new FlowError("input tree contains a symlink");
  if (!lstatSync(path).isDirectory()) return;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isSymbolicLink()) throw new FlowError("input tree contains a symlink");
    if (entry.isDirectory()) refuseLinks(child);
  }
}

/** The regular files of a snapshot: one entry for a file, every file below a directory. */
export function listing(path: string): FileEntry[] {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new FlowError("input tree contains a symlink");
  if (stat.isFile()) return [{ path: basename(path), size: stat.size, sha256: fileSha256(path) }];
  const entries: FileEntry[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new FlowError("input tree contains a symlink");
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) entries.push({ path: relative(path, child).split(sep).join("/"), size: statSync(child).size, sha256: fileSha256(child) });
    }
  };
  walk(path);
  return entries.sort((a, b) => bySegments(a.path, b.path));
}

/** Copy a file or a directory tree, keeping modification times and modes. */
export function copySnapshot(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { recursive: true, preserveTimestamps: true, errorOnExist: false, force: true });
  const fix = (from: string, to: string): void => {
    const stat = statSync(from);
    chmodSync(to, stat.mode & 0o7777);
    if (stat.isDirectory()) for (const name of readdirSync(from)) fix(join(from, name), join(to, name));
    utimesSync(to, stat.atime, stat.mtime);
  };
  fix(source, target);
}

export function removeTree(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** Write a file through a temporary sibling and a rename. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}
