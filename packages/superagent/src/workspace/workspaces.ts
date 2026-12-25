/**
 * Per-task workspaces. Each repository has a home directory (in the matching
 * DSH workspace, see ../lab.ts: `<project>/work/<owner>__<name>`); in it one
 * bare mirror (`mirror.git`) is fetched with a short-lived credential passed
 * on the command line (never stored in git config), and each task gets a full
 * local clone of the mirror under `<home>/<number>`, whose `origin` is the
 * mirror.
 *
 * A full clone rather than `git worktree`: a worktree's git directory lives
 * outside the checkout, and Codex's workspace-write sandbox would refuse the
 * worker's commits there.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Hooks } from "../workflow.js";
import { exec, run, workerEnv } from "../util/exec.js";

export interface WorkspaceSource {
  gitUrl(repo: string): Promise<string>;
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
        await run(["git", "init", "--bare", "-q", mirror], { cwd: this.home(repo) });
      }
      const url = await this.source.gitUrl(repo);
      // Pull request heads too, so a review can check out one that lives in a fork.
      await run(["git", "-C", mirror, "fetch", "--prune", "--quiet", url, "+refs/heads/*:refs/heads/*", "+refs/pull/*/head:refs/pull/*/head"], { cwd: this.home(repo), timeoutMs: 10 * 60_000, redact: [url], signal });
    });
  }

  async hasBranch(repo: string, branch: string): Promise<boolean> {
    const result = await exec(["git", "-C", this.mirror(repo), "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: this.home(repo) });
    return result.code === 0;
  }

  /** The branch a checkout is on; undefined when it has none. */
  async branchOf(path: string): Promise<string | undefined> {
    const result = await exec(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd: path });
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  /**
   * Make sure the task's checkout exists, is on `branch`, and has the mirror's
   * latest refs. A new checkout starts from the remote branch when it exists,
   * else from `base`. An existing one keeps its local commits and fast-forwards
   * to the remote branch when it can. With `pull`, `branch` is a local branch
   * reset to that pull request's head on every call (a review's: never pushed).
   * The caller runs `after_create` once it has read WORKFLOW.md from the new
   * checkout.
   */
  async ensure(spec: { repo: string; number: number; branch: string; base: string; env: Record<string, string>; pull?: number; signal?: AbortSignal }): Promise<{ path: string; created: boolean }> {
    const { signal } = spec;
    await this.syncMirror(spec.repo, signal);
    const path = this.path(spec.repo, spec.number);
    const mirror = this.mirror(spec.repo);
    const pullRef = spec.pull === undefined ? undefined : `origin/pull/${spec.pull}`;
    const fetchPull = async (): Promise<void> => {
      if (spec.pull !== undefined) await run(["git", "fetch", "--quiet", "origin", `+refs/pull/${spec.pull}/head:refs/remotes/origin/pull/${spec.pull}`], { cwd: path, signal });
    };
    const remoteBranch = pullRef ?? ((await this.hasBranch(spec.repo, spec.branch)) ? `origin/${spec.branch}` : `origin/${spec.base}`);
    if (existsSync(join(path, ".git"))) {
      await run(["git", "fetch", "--quiet", "origin"], { cwd: path, signal });
      await fetchPull();
      if (pullRef !== undefined) {
        await run(["git", "checkout", "-q", "-f", "-B", spec.branch, pullRef], { cwd: path, signal });
        return { path, created: false };
      }
      if ((await this.branchOf(path)) !== spec.branch) await run(["git", "checkout", "-q", "-B", spec.branch, remoteBranch], { cwd: path, signal });
      else if (remoteBranch === `origin/${spec.branch}`) await exec(["git", "merge", "--ff-only", "-q", remoteBranch], { cwd: path, signal });
      return { path, created: false };
    }
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { recursive: true });
    try {
      await run(["git", "clone", "-q", "--no-checkout", mirror, path], { cwd: this.home(spec.repo), timeoutMs: 10 * 60_000, signal });
      await fetchPull();
      await run(["git", "checkout", "-q", "-B", spec.branch, remoteBranch], { cwd: path, signal });
      await run(["git", "config", "user.name", this.source.identity.name], { cwd: path });
      await run(["git", "config", "user.email", this.source.identity.email], { cwd: path });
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
  async settle(path: string, message: string): Promise<string> {
    const status = await run(["git", "status", "--porcelain"], { cwd: path });
    if (status.trim() !== "") {
      await run(["git", "add", "-A"], { cwd: path });
      await run(["git", "commit", "-q", "-m", message], { cwd: path });
    }
    return (await run(["git", "rev-parse", "HEAD"], { cwd: path })).trim();
  }

  /** Commits on HEAD that `ref` lacks. */
  async ahead(path: string, ref: string): Promise<number> {
    const result = await exec(["git", "rev-list", "--count", `${ref}..HEAD`], { cwd: path });
    return result.code === 0 ? Number(result.stdout.trim()) : 0;
  }

  /** Push HEAD to the remote branch (fast-forward only), then refresh the mirror. */
  async push(spec: { repo: string; path: string; branch: string }): Promise<string> {
    const sha = (await run(["git", "rev-parse", "HEAD"], { cwd: spec.path })).trim();
    await this.serial(spec.repo, async () => {
      const url = await this.source.gitUrl(spec.repo);
      await run(["git", "push", "--quiet", url, `HEAD:refs/heads/${spec.branch}`], { cwd: spec.path, timeoutMs: 10 * 60_000, redact: [url] });
    });
    await this.syncMirror(spec.repo);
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
