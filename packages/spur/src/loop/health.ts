/** What a long run looks at every few minutes: room on the disks, whether somebody else moved the target branch, and the compute clusters. */
import { existsSync, statfsSync } from "node:fs";
import { WORK_ROOT } from "@tack/devkit";
import { FatalRunError } from "./errors.js";
import type { Lastly } from "./lastly.js";
import type { Run } from "./run.js";
import { look } from "./throttle.js";

/** Minutes between two checks. */
export const HEALTH_MIN = 3;
/** Below this, what ended items left is removed at once; below that, the run stops before the disk is full. */
const SOFT_FREE = 5 * 1024 ** 3;
const HARD_FREE = 1024 ** 3;

export function freeBytes(dir: string): number {
  const { bavail, bsize } = statfsSync(dir);
  return bavail * bsize;
}
export const mib = (bytes: number): number => Math.round(bytes / 1024 ** 2);

export async function runHealthCheck(run: Run, last: Lastly, free = freeBytes): Promise<void> {
  const { state, deps, repository, trunk, branch, busy, log, fact, onFatal, wake } = run;
  if (state.halt === "fatal_env" || state.draining || state.paused) return;

  const disks = [deps.cwd, WORK_ROOT].filter(existsSync).map((dir) => ({ dir, room: free(dir) }));
  const full = disks.find(({ room }) => room < HARD_FREE);
  if (full !== undefined) return onFatal(new FatalRunError(`low disk space on ${full.dir} (${mib(full.room)} MiB free, hard floor ${mib(HARD_FREE)} MiB)`));
  if (disks.some(({ room }) => room < SOFT_FREE)) {
    log("health: disk space below soft threshold; proactively cleaning ended worktrees and builds");
    await last.finishItems("disk-low");
    await deps.finisher.shrink(run.settings.workRoot);
  }

  // A merge under way moves it itself.
  const head = busy.merge ? undefined : await (trunk ? trunk.head() : repository.head(branch));
  if (head !== undefined) {
    if (state.head !== undefined && head !== state.head) log(`health: ${branch} moved externally (${state.head.slice(0, 9)} → ${head.slice(0, 9)})`);
    state.head = head;
    if (state.greenAt !== undefined && (await repository.contains(head, state.greenAt)) === false) {
      log(`health: ${branch} diverged from green commit ${state.greenAt.slice(0, 9)}; new work branches from ${branch} until suites pass`);
      state.greenAt = undefined;
    }
  }

  if (deps.clusterLoad !== undefined) {
    await look(run);
    const total = (key: "running" | "queued") => [...state.clusterLoad.values()].reduce((sum, info) => sum + info[key], 0);
    fact({ fact: "jobs", running: total("running"), queued: total("queued") });
  }
  wake();
}
