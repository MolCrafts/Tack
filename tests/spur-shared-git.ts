/** A real git repository that several runs push their leases to, each from a place of its own. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIn } from "../packages/spur/src/backlog/leases.ts";

const homes: string[] = [];
export const clearShared = (): void => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
};

export function sharedGit() {
  const home = mkdtempSync(join(tmpdir(), "spur-backlog-"));
  homes.push(home);
  const remote = join(home, "remote.git");
  const own = join(home, "own");
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", own]);
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@t"]] as const) git(own, "config", key, value);
  let places = 0;
  const pushes = { count: 0 };
  return {
    remote,
    /** The project whose name the leases bear. */
    project: { project: own, objects: join(own, ".git", "objects") },
    pushes,
    place(down: { on: boolean }) {
      const dir = join(home, `place-${(places += 1)}`);
      const real = gitIn(dir, remote, new AbortController().signal, own);
      const run: typeof real = (args, input) => (args[0] === "push" && (pushes.count += 1), down.on && (args[0] === "fetch" || args[0] === "push") ? Promise.reject(new Error("git failed: no route to host")) : real(args, input));
      return { dir, run };
    },
    /** A commit nobody has yet. */
    commit: () => (git(own, "commit", "-q", "--allow-empty", "-m", "work"), git(own, "rev-parse", "HEAD")),
    /** All that the refs say to who can read the repository. */
    said: () => git(remote, "for-each-ref", "--format=%(authorname) %(authoremail) %(contents)", "refs/autodev"),
    push: (commit: string, branch: string) => void git(own, "push", "-q", remote, `${commit}:refs/heads/${branch}`),
  };
}
