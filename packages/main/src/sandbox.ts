/**
 * How far the engines' own tools may reach. The `tack-main` row sets the upper
 * bound, the DSH session's sandbox mode (its permission preset) may narrow it,
 * and nothing widens it.
 */
import type { SandboxProbe } from "@tack/codex/sandbox";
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
