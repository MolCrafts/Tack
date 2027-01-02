/** Git, run one way by every plugin that merges, tests and cleans up. */
import { execFile } from "node:child_process";

/** Runs git in `dir`. `out` is what it printed, with its complaints when it failed. */
export const git = (dir: string, ...args: string[]): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    execFile("git", ["-C", dir, ...args], { timeout: 30 * 60_000, maxBuffer: 256 * 1024 * 1024 }, (error, out, complaints) => {
      if (error === null) resolve({ code: 0, out });
      else resolve({ code: typeof error.code === "number" ? error.code : -1, out: out + complaints });
    });
  });

/** What git printed, without its last newline. It has to succeed. */
export async function must(dir: string, ...args: string[]): Promise<string> {
  const { code, out } = await git(dir, ...args);
  if (code !== 0) throw new Error(`git ${args.join(" ")} (in ${dir}): ${out.trim().split("\n").slice(-3).join(" ")}`);
  return out.replace(/\n$/, "");
}

export interface Tree {
  path: string;
  branch?: string;
  locked: boolean;
}

/** The worktrees of the repository, the main checkout first. */
export async function worktrees(cwd: string): Promise<Tree[]> {
  const { out } = await git(cwd, "worktree", "list", "--porcelain", "-z");
  return out.split("\0\0").filter((entry) => entry.startsWith("worktree ")).map((entry) => {
    const lines = entry.split("\0");
    const of = (key: string) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
    return { path: of("worktree")!, branch: of("branch")?.replace("refs/heads/", ""), locked: lines.some((line) => /^locked\b/.test(line)) };
  });
}
