/** What the loop looks up in the repository itself instead of asking an agent. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "@tack/devkit";

/** Read-only. `undefined` means git could not say (not a repository, no such branch): the loop then goes by what the agents reported. */
export interface Repository {
  /** Whether everything on `branch` is in `target`. */
  contains(target: string, branch: string): Promise<boolean | undefined>;
  /** The files `branch` changed since it left `target`. */
  changed(target: string, branch: string): Promise<string[] | undefined>;
  /** The branch that is checked out; undefined when none is. */
  current(): Promise<string | undefined>;
  /** The newest commit of `branch`. */
  head(branch: string): Promise<string | undefined>;
  /** What keeps a run from starting in this checkout, in words for a person. */
  preflight(targetBranch: string | undefined, mergeMode: boolean): Promise<string | undefined>;
}

export function repository(cwd: string): Repository {
  const said = async (...args: string[]): Promise<string | undefined> => {
    const { code, out } = await git(cwd, ...args);
    return code === 0 ? out.replace(/\n$/, "") : undefined;
  };
  const head = (branch: string) => said("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
  return {
    head,
    current: () => said("symbolic-ref", "--quiet", "--short", "HEAD"),
    // The names of branches come from agents: none may be read as an option.
    async contains(target, branch) {
      const { code } = await git(cwd, "merge-base", "--is-ancestor", "--end-of-options", branch, target);
      return code === 0 ? true : code === 1 ? false : undefined;
    },
    changed: async (target, branch) => (await said("diff", "--name-only", "-z", "--end-of-options", `${target}...${branch}`, "--"))?.split("\0").filter(Boolean),
    async preflight(targetBranch, mergeMode) {
      const dir = await said("rev-parse", "--absolute-git-dir");
      if (dir === undefined) return undefined;
      if (targetBranch !== undefined && (await head(targetBranch)) === undefined) return `target branch "${targetBranch}" does not exist in ${cwd}`;
      const unfinished = ["MERGE_HEAD", "REBASE_HEAD", "REVERT_HEAD", "index.lock"].find((name) => mergeMode && existsSync(join(dir, name)));
      if (unfinished !== undefined) return `unfinished git operation (${unfinished}) in ${cwd}`;
      // Every commit and merge of the run bears it. Only the person sets it: without one the run does not start, and git may not make one out of the login and the host.
      if ((await said("-c", "user.useConfigOnly=true", "var", "GIT_COMMITTER_IDENT")) === undefined) return `git knows no name to commit under in ${cwd}; set yours: git config user.name "…" && git config user.email "…"`;
      return undefined;
    },
  };
}
