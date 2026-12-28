/**
 * Per-task workspaces. Each repository has a home directory (in the matching
 * DSH workspace, see ../lab.ts: `<project>/work/<owner>__<name>`); in it one
 * bare mirror (`mirror.git`) is the only repository that meets GitHub, with a
 * short-lived token that is never stored (../util/git.ts); each task gets a
 * full local clone of the mirror under `<home>/<number>`, whose `origin` is
 * the mirror. A task's commits are pushed from the mirror too, so the token
 * never enters a directory a worker can write to.
 *
 * A full clone rather than `git worktree`: a worktree's git directory lives
 * outside the checkout, and Codex's workspace-write sandbox would refuse the
 * worker's commits there.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Hooks } from "../workflow.js";
import { workerEnv } from "../util/env.js";
import { exec } from "../util/exec.js";
import { git, type GitRemote, ownsGitDir, sealCheckout, tryGit } from "../util/git.js";

const NETWORK_TIMEOUT_MS = 10 * 60_000;

export interface WorkspaceSource {
  gitRemote(repo: string): Promise<GitRemote>;
  readonly identity: { name: string; email: string };
}

export function slug(text: string, max = 40): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "task";
}

/** A repository's home directory: where its mirror and task checkouts live. */
export type RepoHome = (repo: string) => string;

function checkRepo(repo: string): string[] {
  const parts = repo.split("/");
  if (parts.length !== 2 || parts.some((p) => !/^[\w.-]+$/.test(p) || p === "." || p === "..")) throw new Error(`not a repository and number: ${JSON.stringify(repo)}`);
  return parts;
}

export class Workspaces {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly locate: RepoHome;

  /** `home` is a repository's home directory, or a directory under which each one is `work/<owner>__<name>`. */
  constructor(
    home: RepoHome | string,
    private readonly source: WorkspaceSource,
  ) {
    this.locate = typeof home === "string" ? (repo) => join(resolve(home), "work", checkRepo(repo).join("__")) : home;
  }

  /** The repository's home directory (created on first use). */
  home(repo: string): string {
    checkRepo(repo);
    const dir = resolve(this.locate(repo));
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  mirror(repo: string): string {
    return join(this.home(repo), "mirror.git");
  }

  path(repo: string, number: number): string {
    checkRepo(repo);
    if (!Number.isInteger(number) || number < 0) throw new Error(`not a repository and number: ${JSON.stringify(repo)} #${number}`);
    const home = resolve(this.locate(repo));
    const dir = resolve(home, String(number));
    if (!dir.startsWith(home + sep)) throw new Error(`workspace path escapes the repository's home: ${dir}`);
    return dir;
  }

  /** Serialize git operations per repository mirror. */
  private serial<T>(repo: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(repo) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.locks.set(repo, next);
    return next;
  }

  /** Bring the mirror's branches up to date with the remote. */
  syncMirror(repo: string, signal?: AbortSignal): Promise<void> {
    return this.serial(repo, async () => {
      const mirror = this.mirror(repo);
      if (!existsSync(mirror)) {
        mkdirSync(mirror, { recursive: true });
        await git(["init", "--bare", "-q", mirror], { cwd: this.home(repo) });
      }
      const remote = await this.source.gitRemote(repo);
      // Pull request heads too, so a review can check out one that lives in a fork.
      await git(["fetch", "--prune", "--quiet", remote.url, "+refs/heads/*:refs/heads/*", "+refs/pull/*/head:refs/pull/*/head"], { cwd: mirror, timeoutMs: NETWORK_TIMEOUT_MS, remote, signal });
    });
  }

  /** A file of a branch as the mirror has it, whatever a checkout holds; undefined when the branch has no such file. */
  async fileOn(repo: string, branch: string, file: string): Promise<string | undefined> {
    const cwd = this.mirror(repo);
    const listed = await git(["ls-tree", "--name-only", `refs/heads/${branch}`, "--", file], { cwd });
    return listed.trim() === "" ? undefined : git(["cat-file", "blob", `refs/heads/${branch}:${file}`], { cwd });
  }

  async hasBranch(repo: string, branch: string): Promise<boolean> {
    const result = await tryGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: this.mirror(repo) });
    return result.code === 0;
  }

  /** The branch a checkout is on; undefined when it has none. */
  async branchOf(path: string): Promise<string | undefined> {
    const result = await tryGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: path });
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  /** The host's git may enter this checkout: a worker's configuration of it is gone. */
  private seal(repo: string, path: string): Promise<void> {
    return sealCheckout(path, this.mirror(repo), this.source.identity);
  }

  /**
   * Make sure the task's checkout exists, is on `branch`, and has the mirror's
   * latest refs. A new checkout starts from the remote branch when it exists,
   * else from `base`. An existing one keeps its local commits and fast-forwards
   * to the remote branch when it can. With `pull`, `branch` is a local branch
   * reset to that pull request's head on every call (a review's: never pushed).
   * The caller runs `after_create`.
   */
  async ensure(spec: { repo: string; number: number; branch: string; base: string; pull?: number; signal?: AbortSignal }): Promise<{ path: string; created: boolean }> {
    const { signal } = spec;
    await this.syncMirror(spec.repo, signal);
    const path = this.path(spec.repo, spec.number);
    const mirror = this.mirror(spec.repo);
    const pullRef = spec.pull === undefined ? undefined : `origin/pull/${spec.pull}`;
    const fetchPull = async (): Promise<void> => {
      if (spec.pull !== undefined) await git(["fetch", "--quiet", "origin", `+refs/pull/${spec.pull}/head:refs/remotes/origin/pull/${spec.pull}`], { cwd: path, signal });
    };
    const remoteBranch = pullRef ?? ((await this.hasBranch(spec.repo, spec.branch)) ? `origin/${spec.branch}` : `origin/${spec.base}`);
    if (ownsGitDir(path)) {
      await this.seal(spec.repo, path);
      await git(["fetch", "--quiet", "origin"], { cwd: path, signal });
      await fetchPull();
      if (pullRef !== undefined) {
        await git(["checkout", "-q", "-f", "-B", spec.branch, pullRef], { cwd: path, signal });
        return { path, created: false };
      }
      if ((await this.branchOf(path)) !== spec.branch) await git(["checkout", "-q", "-B", spec.branch, remoteBranch], { cwd: path, signal });
      else if (remoteBranch === `origin/${spec.branch}`) await tryGit(["merge", "--ff-only", "-q", remoteBranch], { cwd: path, signal });
      return { path, created: false };
    }
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { recursive: true });
    try {
      await git(["clone", "-q", "--no-checkout", mirror, path], { cwd: this.home(spec.repo), timeoutMs: NETWORK_TIMEOUT_MS, signal });
      await this.seal(spec.repo, path);
      await fetchPull();
      await git(["checkout", "-q", "-B", spec.branch, remoteBranch], { cwd: path, signal });
    } catch (error) {
      rmSync(path, { recursive: true, force: true });
      throw error;
    }
    return { path, created: true };
  }

  /**
   * Commit the worker's change (workers leave it uncommitted: Codex's
   * workspace-write sandbox keeps `.git` read-only); returns HEAD.
   */
  async settle(repo: string, path: string, message: string): Promise<string> {
    await this.seal(repo, path);
    const status = await git(["status", "--porcelain"], { cwd: path });
    if (status.trim() !== "") {
      await git(["add", "-A"], { cwd: path });
      await git(["commit", "-q", "-m", message], { cwd: path });
    }
    return (await git(["rev-parse", "HEAD"], { cwd: path })).trim();
  }

  /** Commits on HEAD that `ref` lacks. */
  async ahead(path: string, ref: string): Promise<number> {
    const result = await tryGit(["rev-list", "--count", `${ref}..HEAD`], { cwd: path });
    return result.code === 0 ? Number(result.stdout.trim()) : 0;
  }

  /** What HEAD changes since it left `base`, as a file in the checkout's `.git` (a reviewer may have no shell to ask git with). */
  async changeOf(path: string, base: string): Promise<string> {
    const file = join(path, ".git", "superagent-review", "change.diff");
    mkdirSync(dirname(file), { recursive: true });
    await git(["diff", "--no-ext-diff", "--no-textconv", `--output=${file}`, `origin/${base}...HEAD`], { cwd: path });
    return file;
  }

  /** Push HEAD to the remote branch (fast-forward only) by way of the mirror, then refresh the mirror. */
  async push(spec: { repo: string; path: string; branch: string; signal?: AbortSignal }): Promise<string> {
    await this.seal(spec.repo, spec.path);
    const sha = (await git(["rev-parse", "HEAD"], { cwd: spec.path })).trim();
    const cwd = this.mirror(spec.repo);
    const ref = `refs/superagent/${randomUUID()}`;
    await this.serial(spec.repo, async () => {
      await git(["fetch", "--quiet", "--no-tags", spec.path, `+HEAD:${ref}`], { cwd, timeoutMs: NETWORK_TIMEOUT_MS });
      try {
        const remote = await this.source.gitRemote(spec.repo);
        await git(["push", "--quiet", remote.url, `${sha}:refs/heads/${spec.branch}`], { cwd, timeoutMs: NETWORK_TIMEOUT_MS, remote, signal: spec.signal });
      } finally {
        await tryGit(["update-ref", "-d", ref], { cwd });
      }
    });
    await this.syncMirror(spec.repo, spec.signal);
    return sha;
  }

  async remove(spec: { repo: string; number: number; hooks: Hooks | undefined; env: Record<string, string>; signal?: AbortSignal }): Promise<void> {
    const path = this.path(spec.repo, spec.number);
    if (!existsSync(path)) return;
    if (spec.hooks?.before_remove) await runHook("before_remove", spec.hooks.before_remove, path, spec.hooks.timeout_ms, spec.env, false, spec.signal).catch(() => undefined);
    await rm(path, { recursive: true, force: true });
  }
}

/**
 * Symphony hook semantics: `bash -lc` in the workspace, bounded; `fatal` decides
 * whether failure throws. It is over when the script exits: a daemon it leaves
 * running is neither waited for nor killed. Its timeout, or the attempt's
 * `signal`, ends the script with everything it started.
 */
export async function runHook(name: string, script: string, cwd: string, timeoutMs: number, env: Record<string, string>, fatal: boolean, signal?: AbortSignal): Promise<void> {
  const result = await exec(["bash", "-lc", script], { cwd, timeoutMs, env: workerEnv(env), signal });
  if (result.code === 0) return;
  const message = `hook ${name} failed (exit ${result.code}${result.timedOut ? ", timed out" : ""}): ${(result.stderr || result.stdout).trim().slice(-2000)}`;
  if (fatal) throw new Error(message);
}
