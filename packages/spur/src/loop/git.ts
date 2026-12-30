/**
 * What the loop looks up in the repository itself instead of asking an agent.
 * Read-only. `undefined` means git could not say (not a repository, no such
 * branch): the loop then goes by what the agents reported.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface Repository {
  /** Whether everything on `branch` is in `target`. */
  contains(target: string, branch: string): Promise<boolean | undefined>;
  /** The files `branch` changed since it left `target`. */
  changed(target: string, branch: string): Promise<string[] | undefined>;
  /** The newest commit of `branch`. */
  head(branch: string): Promise<string | undefined>;
  /** Current HEAD commit of a worktree directory, or undefined when unavailable. */
  worktreeHead?(worktree: string): Promise<string | undefined>;
  /** Hard-reset a worktree back to `sha` and clean untracked files before retrying an interrupted step. */
  resetWorktree?(worktree: string, sha: string): Promise<boolean>;
  /** Fast preflight check on the checkout before spending tokens; returns a human-readable problem or undefined. */
  preflight?(targetBranch: string | undefined, mergeMode: boolean): Promise<string | undefined>;
  /** Zero-mutation conflict probe (`git merge-tree --write-tree`) between `target` and `branch`; returns conflicting file paths or undefined when unsupported. */
  wouldConflict?(target: string, branch: string): Promise<string[] | undefined>;
}

export function repository(cwd: string): Repository {
  const gitAt = (dir: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile("git", ["-C", dir, ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, out) => {
        resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, out });
      });
    });
  const git = (...args: string[]) => gitAt(cwd, ...args);
  const usable = (...refs: string[]) => refs.every((ref) => ref !== "" && !ref.startsWith("-") && !/\s/.test(ref));
  return {
    async contains(target, branch) {
      if (!usable(target, branch)) return undefined;
      const { code } = await git("merge-base", "--is-ancestor", branch, target);
      return code === 0 ? true : code === 1 ? false : undefined;
    },
    async changed(target, branch) {
      if (!usable(target, branch)) return undefined;
      const { code, out } = await git("diff", "--name-only", "-z", `${target}...${branch}`, "--");
      return code === 0 ? out.split("\0").filter((path) => path !== "") : undefined;
    },
    async head(branch) {
      if (!usable(branch)) return undefined;
      const { code, out } = await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
      return code === 0 ? out.trim() : undefined;
    },
    async worktreeHead(worktree) {
      if (!worktree || !existsSync(worktree)) return undefined;
      const { code, out } = await gitAt(worktree, "rev-parse", "--verify", "--quiet", "HEAD");
      return code === 0 ? out.trim() : undefined;
    },
    async resetWorktree(worktree, sha) {
      if (!worktree || !existsSync(worktree) || !/^[0-9a-f]{7,40}$/i.test(sha)) return false;
      const reset = await gitAt(worktree, "reset", "--hard", sha);
      if (reset.code !== 0) return false;
      const clean = await gitAt(worktree, "clean", "-fd");
      return clean.code === 0;
    },
    async preflight(targetBranch, mergeMode) {
      const top = await git("rev-parse", "--git-dir");
      if (top.code !== 0) return undefined;
      const gitDir = top.out.trim();
      if (targetBranch !== undefined && usable(targetBranch)) {
        const ref = await git("rev-parse", "--verify", "--quiet", `refs/heads/${targetBranch}`);
        if (ref.code !== 0) return `target branch "${targetBranch}" does not exist in ${cwd}`;
      }
      if (mergeMode) {
        for (const marker of ["MERGE_HEAD", "REBASE_HEAD", "REVERT_HEAD", "index.lock"]) {
          const full = gitDir.startsWith("/") ? join(gitDir, marker) : join(cwd, gitDir, marker);
          if (existsSync(full)) return `unfinished git operation (${marker}) in ${cwd}`;
        }
      }
      // Every commit and merge of the run bears it. Only the person sets it: without one the run does not start, and git may not make one out of the login and the host.
      if ((await git("-c", "user.useConfigOnly=true", "var", "GIT_COMMITTER_IDENT")).code !== 0) return `git knows no name to commit under in ${cwd}; set yours: git config user.name "…" && git config user.email "…"`;
      return undefined;
    },
    async wouldConflict(target, branch) {
      if (!usable(target, branch)) return undefined;
      const { code, out } = await git("merge-tree", "--write-tree", "--name-only", target, branch);
      if (code === 0) return [];
      if (code !== 1) return undefined;
      // `git merge-tree --write-tree --name-only` prints tree oid, then conflicted file names until blank line.
      const lines = out.split("\n");
      const files: string[] = [];
      for (const line of lines.slice(1)) {
        const trimmed = line.trim();
        if (trimmed === "") break;
        if (!trimmed.startsWith("CONFLICT ") && !trimmed.startsWith("Auto-merging ")) files.push(trimmed);
      }
      return files;
    },
  };
}
