/**
 * Commits bear the name git is configured with on this machine. `tack` puts
 * the directory of ../guard/git first on its own PATH before it starts
 * anything, so the main agent, its subagents, the workers of every plugin and
 * their shells, whatever engine they run on, find that git before the real one.
 */
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** src/ and lib/ both sit one level below the package root. */
export const GIT_GUARD = resolve(dirname(fileURLToPath(import.meta.url)), "..", "guard");
const NAMES = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;

const runs = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** Changes `env` in place. A `tack` started by an agent of another one keeps what that one set: the names in its environment may be the agent's. */
export function guardGit(env: NodeJS.ProcessEnv = process.env): void {
  if (env.TACK_GIT !== undefined || process.platform === "win32") return;
  const path = (env.PATH ?? "").split(delimiter);
  const real = path.map((dir) => join(dir, "git")).find(runs);
  if (real === undefined) return;
  env.TACK_GIT = real;
  for (const name of NAMES) if (env[name] !== undefined) env[`TACK_${name}`] = env[name];
  env.PATH = [GIT_GUARD, ...path].join(delimiter);
}
