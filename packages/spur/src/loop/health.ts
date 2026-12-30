/**
 * Periodic runtime health probes for long-running Spur loops:
 * - H1: Disk space watchdog (proactive cleanup at soft limit, fatal halt at hard floor)
 * - H2: Target branch external drift & `<prefix>green` ancestry check
 * - L3: Remote compute cluster load/availability sampling
 */
import { WORK_ROOT } from "@tack/devkit";
import { every } from "../pulse.js";
import { FatalRunError } from "./errors.js";
import type { Lastly } from "./lastly.js";
import { freeBytes } from "./preflight.js";
import type { Run } from "./run.js";

/** Default periodic health check interval in minutes. */
export const HEALTH_MIN = 3;
/** Trigger proactive cleanup when free disk space drops below 5 GiB. */
export const SOFT_FREE_BYTES = 5 * 1024 ** 3;
/** Halt cleanly before ENOSPC when free disk space drops below 1 GiB. */
export const HARD_FREE_BYTES = 1 * 1024 ** 3;

export interface HealthOptions {
  softFreeBytes?: number;
  hardFreeBytes?: number;
  freeBytesOf?: (dir: string) => number | undefined;
}

/** Run one deterministic health & drift check pass. */
export async function runHealthCheck(run: Run, last: Lastly, options: HealthOptions = {}): Promise<void> {
  const { state, deps, repository, trunk, branch, log, fact, wake } = run;
  if (state.halt === "fatal_env" || state.draining || state.paused) return;

  const soft = options.softFreeBytes ?? SOFT_FREE_BYTES;
  const hard = options.hardFreeBytes ?? HARD_FREE_BYTES;
  const free = options.freeBytesOf ?? freeBytes;

  // H1: Disk space check on both checkout volume and WORK_ROOT.
  const dirs = [deps.cwd, WORK_ROOT].filter((d): d is string => d !== undefined);
  let lowSoft = false;
  for (const dir of dirs) {
    const avail = free(dir);
    if (avail === undefined) continue;
    if (avail < hard) {
      const mib = Math.round(avail / (1024 * 1024));
      const msg = `low disk space on ${dir} (${mib} MiB free, hard floor ${Math.round(hard / (1024 * 1024))} MiB)`;
      log(`health: ${msg}; halting run before ENOSPC`);
      if (run.onFatal !== undefined) run.onFatal(new FatalRunError(msg));
      else {
        state.halt = "fatal_env";
        state.fatalError ??= msg;
        wake();
      }
      return;
    }
    if (avail < soft) lowSoft = true;
  }
  if (lowSoft) {
    log("health: disk space below soft threshold; proactively cleaning ended worktrees and builds");
    await last.finishItems("disk-low").catch(() => undefined);
  }

  // H2: External target branch drift and `<prefix>green` ancestry validation (skipped while a merge round is actively landing).
  if (!run.busy?.merge) {
    const head = trunk !== undefined ? await trunk.head().catch(() => undefined) : await repository.head(branch).catch(() => undefined);
    if (head !== undefined) {
      if (state.head !== undefined && head !== state.head) {
        log(`health: ${branch} moved externally (${state.head.slice(0, 9)} → ${head.slice(0, 9)})`);
        state.head = head;
        wake();
      } else if (state.head === undefined) {
        state.head = head;
      }
      if (state.greenAt !== undefined && (await repository.contains(head, state.greenAt).catch(() => undefined)) === false) {
        log(`health: ${branch} diverged from green commit ${state.greenAt.slice(0, 9)}; new work branches from ${branch} until suites pass`);
        state.greenAt = undefined;
        wake();
      }
    }
  }

  // L3: Refresh remote cluster queue depth & open state.
  if (deps.clusterLoad !== undefined) {
    const snapshot = await deps.clusterLoad().catch(() => undefined);
    if (snapshot !== undefined) {
      const wasDown = state.clusterLoad.size > 0 && [...state.clusterLoad.values()].every((c) => !c.open);
      state.clusterLoad.clear();
      for (const [name, info] of Object.entries(snapshot)) state.clusterLoad.set(name, info);
      const total = (key: "running" | "queued") => Object.values(snapshot).reduce((sum, info) => sum + info[key], 0);
      fact({ fact: "jobs", running: total("running"), queued: total("queued") });
      const nowUp = [...state.clusterLoad.values()].some((c) => c.open);
      if (wasDown && nowUp) wake();
    }
  }
}

/** Start periodic background health checks; returns a stop function. */
export function monitorHealth(run: Run, last: Lastly): () => void {
  const active = run.deps.cwd !== undefined || run.trunk !== undefined || run.deps.clusterLoad !== undefined;
  return every(active ? HEALTH_MIN : 0, () => runHealthCheck(run, last));
}
