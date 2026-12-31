/**
 * Where Tack puts what it leaves on disk while it works on a project: job
 * run directories, worktrees, evidence, ledgers. All of it is in `.tack/` of
 * that project, which ignores itself in git; nothing goes beside the project
 * or to a directory of its own elsewhere. What only this process reads for a
 * moment belongs in the system's temporary directory instead.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Builds and scratch files of work items, in <WORK_ROOT>/<work>/<item>/, on this
 * host and on every machine that builds: a literal path, since the temporary
 * directory of one machine says nothing about another's.
 */
export const WORK_ROOT = "/tmp/tack-work";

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

/** Ignored files of a worktree that a build or a tool makes again. Anything else ignored may be somebody's only copy. */
export const REMADE = /^(node_modules|target|build([-_.].*)?|cmake-build-.*|_deps|dist|out|lib|bin|obj|coverage|CMakeFiles|CMakeCache\.txt|compile_commands\.json|__pycache__|\.?venv|\.(pytest|mypy|ruff|rslib|rspack)?_?cache|\.tox|\.turbo|\.next|\.eggs|.*\.egg-info|.*\.(pyc|o|a|so|dylib|mod|tsbuildinfo)|\.DS_Store)$/;
