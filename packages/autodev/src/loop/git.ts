/**
 * What the loop looks up in the repository itself instead of asking an agent.
 * Read-only. `undefined` means git could not say (not a repository, no such
 * branch): the loop then goes by what the agents reported.
 */
import { execFile } from "node:child_process";

export interface Repository {
  /** Whether everything on `branch` is in `target`. */
  contains(target: string, branch: string): Promise<boolean | undefined>;
  /** The files `branch` changed since it left `target`. */
  changed(target: string, branch: string): Promise<string[] | undefined>;
  /** The newest commit of `branch`. */
  head(branch: string): Promise<string | undefined>;
}

export function repository(cwd: string): Repository {
  const git = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile("git", ["-C", cwd, ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, out) => {
        resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, out });
      });
    });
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
  };
}
