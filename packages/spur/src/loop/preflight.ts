/**
 * Fast deterministic preflight checks run by the host before spending any LLM
 * or compute tokens (Bootstrap / Verifier / Census).
 */
import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import type { Repository } from "./git.js";
import type { Settings } from "./settings.js";

/** Minimum free disk space required on the checkout volume (512 MiB). */
const MIN_FREE_BYTES = 512 * 1024 * 1024;

export interface PreflightResult {
  ok: boolean;
  reason?: string;
}

/** Check disk space on `dir`; returns undefined when the host cannot report it. */
export function freeBytes(dir: string): number | undefined {
  try {
    const stat = statfsSync(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return undefined;
  }
}

export async function runPreflight(
  repository: Repository,
  settings: Pick<Settings, "targetBranch" | "merge">,
  cwd?: string,
  minFreeBytes: number = MIN_FREE_BYTES,
): Promise<PreflightResult> {
  if (cwd !== undefined && existsSync(cwd)) {
    const available = freeBytes(cwd);
    if (available !== undefined && available < minFreeBytes) {
      const mib = Math.round(available / (1024 * 1024));
      return { ok: false, reason: `preflight: low disk space on ${cwd} (${mib} MiB free, need at least ${Math.round(minFreeBytes / (1024 * 1024))} MiB)` };
    }
  }
  if (repository.preflight !== undefined) {
    const problem = await repository.preflight(settings.targetBranch || undefined, settings.merge !== undefined);
    if (problem !== undefined) return { ok: false, reason: `preflight: ${problem}` };
  }
  if (cwd !== undefined && settings.merge !== undefined) {
    const gitDir = join(cwd, ".git");
    for (const marker of ["MERGE_HEAD", "REBASE_HEAD", "REVERT_HEAD", "index.lock"]) {
      if (existsSync(join(gitDir, marker))) {
        return { ok: false, reason: `preflight: repository has an unfinished git operation (${marker}); clean it before starting a merge run` };
      }
    }
  }
  return { ok: true };
}
