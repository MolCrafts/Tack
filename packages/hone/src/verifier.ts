/**
 * Immutable external verifier runner for `@tack/hone`.
 * Executes a locked read-only verifier command outside the agent worktree
 * and parses its JSON verdict (`ok`, `systems`, `checks`, `holdout`).
 */
import { runProcess } from "@tack/devkit";
import type { HoldoutResult, PhysicsCheck, SystemScore } from "./types.js";

export interface VerifierVerdict {
  ok: boolean;
  systems: SystemScore[];
  checks: PhysicsCheck[];
  holdout?: HoldoutResult;
  note?: string;
}

/**
 * Run an external verifier command with `HONE_CANDIDATE_CWD` and `HONE_CANDIDATE_COMMIT`
 * in its environment. The command prints a JSON object matching `VerifierVerdict` on its
 * final stdout line.
 */
export async function runExternalVerifier(
  command: string,
  opts: { cwd: string; candidateCwd: string; commit?: string; signal?: AbortSignal },
): Promise<VerifierVerdict> {
  const result = await runProcess(["sh", "-lc", command], {
    cwd: opts.cwd,
    signal: opts.signal,
    env: {
      ...process.env,
      HONE_CANDIDATE_CWD: opts.candidateCwd,
      ...(opts.commit && { HONE_CANDIDATE_COMMIT: opts.commit }),
    },
  });
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  const last = lines.at(-1);
  if (!last) {
    return { ok: false, systems: [], checks: [], note: result.stderr.trim() || `Verifier exited ${result.code}` };
  }
  try {
    const parsed = JSON.parse(last) as Partial<VerifierVerdict>;
    const systems = Array.isArray(parsed.systems) ? parsed.systems : [];
    const checks = Array.isArray(parsed.checks) ? parsed.checks : [];
    const ok = result.code === 0 && parsed.ok === true && checks.every((c) => c.ok);
    return { ok, systems, checks, holdout: parsed.holdout, note: parsed.note };
  } catch {
    return { ok: false, systems: [], checks: [], note: `Verifier output was not JSON: ${last.slice(0, 160)}` };
  }
}
