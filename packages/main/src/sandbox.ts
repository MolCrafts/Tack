/**
 * How far the engines' own tools may reach. The `tack-main` row sets the upper
 * bound, the DSH session's sandbox mode (its permission preset) may narrow it,
 * and nothing widens it.
 */
import { tmpdir } from "node:os";
import { runProcess } from "@tack/devkit";
import type { Permissions } from "@tack/harness";

/** From the narrowest to the widest. */
const LEVELS: readonly Permissions[] = ["read-only", "workspace-write", "full"];

export function narrower(a: Permissions, b: Permissions): Permissions {
  return LEVELS[Math.min(LEVELS.indexOf(a), LEVELS.indexOf(b))]!;
}

/** DSH's sandbox modes by the harness layer's names. */
const DSH_MODES: Readonly<Record<string, Permissions>> = { "read-only": "read-only", "workspace-write": "workspace-write", "danger-full-access": "full" };

export function levelOfMode(mode: string): Permissions {
  const level = DSH_MODES[mode];
  if (level === undefined) throw new Error(`tack-main: unknown sandbox mode "${mode}"`);
  return level;
}

/** `refused`: the machine does not let the sandbox start. `unknown`: the check itself did not run, which says nothing about the sandbox. */
export type SandboxProbe = { state: "works" } | { state: "refused" | "unknown"; reason: string };

/** What the sandboxes print when the kernel or an outer sandbox refuses them: Seatbelt, bubblewrap, Landlock, seccomp. */
const REFUSED = /sandbox_apply|bwrap|bubblewrap|landlock|seccomp|namespace/i;
const PROBE_MS = 20_000;

/** Whether Codex's OS sandbox starts here (Linux bubblewrap / macOS Seatbelt), asked of the Codex the engine runs. */
export async function probeSandbox(binary: string, timeoutMs = PROBE_MS): Promise<SandboxProbe> {
  if (process.platform !== "darwin" && process.platform !== "linux") return { state: "works" };
  try {
    const { code, stderr, stopped } = await runProcess([process.execPath, binary, "sandbox", "-c", 'sandbox_mode="workspace-write"', "--", "true"], { cwd: tmpdir(), timeoutMs, maxOutput: 2000 });
    if (stopped !== undefined) return { state: "unknown", reason: `no answer within ${timeoutMs / 1000} s` };
    if (code === 0) return { state: "works" };
    const reason = stderr.trim() === "" ? `it exited with ${code ?? "a signal"}` : stderr.trim();
    return { state: REFUSED.test(reason) ? "refused" : "unknown", reason };
  } catch (error) {
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The bound of a row that sets none. Only a machine that refuses the sandbox runs without one; a check that failed keeps it. */
export function defaultLevel(probe: SandboxProbe, warn: (message: string) => void): Permissions {
  if (probe.state === "works") return "workspace-write";
  if (probe.state === "refused") {
    warn(`tack-main: this machine refuses Codex's sandbox; the main agent runs without one (set \`permissions\` on the tack-main row to choose): ${probe.reason}`);
    return "full";
  }
  warn(`tack-main: could not check Codex's sandbox; the main agent keeps workspace-write (set \`permissions\` on the tack-main row to choose): ${probe.reason}`);
  return "workspace-write";
}
