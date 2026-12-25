/**
 * Where Tack puts what it leaves on disk while it works on a project: job
 * run directories, worktrees, evidence, ledgers. All of it is in `.tack/` of
 * that project, which ignores itself in git; nothing goes beside the project
 * or to a directory of its own elsewhere. What only this process reads for a
 * moment belongs in the system's temporary directory instead.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The git checkout `cwd` is in, or `cwd` itself when it is in none. */
export function projectRoot(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === dirname(dir)) return resolve(cwd);
  }
}

/** `<project>/.tack/<parts>` of the project `cwd` is in, made when missing. */
export function projectDir(cwd: string, ...parts: string[]): string {
  const root = join(projectRoot(cwd), ".tack");
  const dir = join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  const ignore = join(root, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  return dir;
}
