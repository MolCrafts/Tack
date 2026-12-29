/**
 * Per-task workspaces. Each repository has a home directory (in the matching
 * DSH workspace, see ../lab.ts: `<project>/work/<owner>__<name>`); in it one
 * bare mirror (`mirror.git`) is the only repository that meets GitHub, with a
 * short-lived token that is never stored (../util/git.ts); each task gets a
 * full local clone of the mirror under `<home>/<number>`, whose `origin` is
 * the mirror. Nothing is ever pushed.
 *
 * A full clone rather than `git worktree`: a worktree's git directory lives
 * outside the checkout, where a confined reader could not run git's own writes.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { git, type GitRemote, ownsGitDir, sealCheckout } from "../util/git.js";

const NETWORK_TIMEOUT_MS = 10 * 60_000;

export interface WorkspaceSource {
  gitRemote(repo: string): Promise<GitRemote>;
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

  /**
   * The task's checkout, as new: at the head of its pull request, or of the
   * branch `base` when it is about an issue. Whatever a reader left in it is gone.
   */
  async ensure({ repo, number, base, pull, signal }: { repo: string; number: number; base: string; pull: boolean; signal?: AbortSignal }): Promise<{ path: string; head: string }> {
    await this.syncMirror(repo, signal);
    const path = this.path(repo, number);
    const mirror = this.mirror(repo);
    if (!ownsGitDir(path)) {
      rmSync(path, { recursive: true, force: true });
      mkdirSync(path, { recursive: true });
      await git(["clone", "-q", "--no-checkout", mirror, path], { cwd: this.home(repo), timeoutMs: NETWORK_TIMEOUT_MS, signal });
    }
    // The host's git enters it only now: a reader's configuration of it is gone.
    await sealCheckout(path, mirror);
    await git(["fetch", "--quiet", "--prune", "origin"], { cwd: path, signal });
    // Pull request heads too: one may live in a fork.
    if (pull) await git(["fetch", "--quiet", "origin", `+refs/pull/${number}/head:refs/remotes/origin/pull/${number}`], { cwd: path, signal });
    await git(["checkout", "-q", "-f", "--detach", pull ? `origin/pull/${number}` : `origin/${base}`], { cwd: path, signal });
    await git(["clean", "-ffdxq"], { cwd: path, signal });
    return { path, head: (await git(["rev-parse", "HEAD"], { cwd: path, signal })).trim() };
  }

  /** What HEAD changes since it left `base`, as a file in the checkout's `.git` (a reader may have no shell to ask git with). */
  async changeOf(path: string, base: string): Promise<string> {
    const file = join(path, ".git", "rein-review", "change.diff");
    mkdirSync(dirname(file), { recursive: true });
    await git(["diff", "--no-ext-diff", "--no-textconv", `--output=${file}`, `origin/${base}...HEAD`], { cwd: path });
    return file;
  }

  async remove(repo: string, number: number): Promise<void> {
    await rm(this.path(repo, number), { recursive: true, force: true });
  }
}
