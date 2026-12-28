/**
 * Digests of directories. A package is known by its files without Python's
 * caches: running its tests leaves some, and they change nothing it says. So
 * publication drops them, and every comparison of packages leaves them out.
 * Materials and Skill snapshots are known by every file.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { FlowError, bySegments } from "./files.js";
import { sha256Hex } from "./json.js";

const isCache = (name: string): boolean => name === "__pycache__" || name.endsWith(".pyc");

/** Whether a relative path is, or lies in, one of Python's caches. */
export const isCachePath = (rel: string): boolean => rel.split("/").some(isCache);

/** The regular files below `dir`, by path segments, each as "path\0bytes\0". */
function digestOf(dir: string, counts: (rel: string) => boolean, link: string): string {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new FlowError(lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() ? `${link}: ${dir}` : `package directory is missing: ${dir}`);
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) throw new FlowError(`${link}: ${path}`);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(relative(dir, path).split(sep).join("/"));
    }
  };
  walk(dir);
  const parts = files.filter(counts).sort(bySegments).flatMap((file) => [Buffer.from(file, "utf8"), Buffer.from([0]), readFileSync(join(dir, file)), Buffer.from([0])]);
  return sha256Hex(Buffer.concat(parts));
}

/** The digest of every file: materials, Skill snapshots and deliverables that are no package. */
export function directoryDigest(dir: string): string {
  return digestOf(dir, () => true, "package contains a symlink");
}

/** The digest of a package: its files without `__pycache__` and `.pyc`; symbolic links refused. */
export function stagePackageDigest(dir: string): string {
  return digestOf(dir, (rel) => !isCachePath(rel), "symlinks are not allowed in the initial package");
}

/**
 * What a published package is known by: `recorded`, while its files are those
 * it was published with, else their digest now. Stage07 used to count the
 * caches, so a digest it recorded holds as well.
 */
export function publishedDigest(dir: string, recorded: unknown): string {
  const digest = stagePackageDigest(dir);
  return digest !== recorded && directoryDigest(dir) === recorded ? String(recorded) : digest;
}

/** Remove Python's caches from a package's own copy. */
export function dropCaches(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (isCache(entry.name)) rmSync(path, { recursive: true, force: true });
    else if (entry.isDirectory()) dropCaches(path);
  }
}
