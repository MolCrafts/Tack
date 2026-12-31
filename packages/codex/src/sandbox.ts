/**
 * Whether this machine lets Codex's sandbox start. A container without user
 * namespaces does not: a thread held to `read-only` answers there, but none of
 * its commands runs, so it has read nothing.
 */
import { tmpdir } from "node:os";
import { runProcess } from "@tack/devkit";
import { codexBinary } from "./binary.js";
import { codexUnsandboxed } from "./credentials.js";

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
    // Codex warns about other things first; a log shows one line.
    const refusal = stderr.split("\n").find((line) => REFUSED.test(line));
    if (refusal !== undefined) return { state: "refused", reason: refusal.trim() };
    return { state: "unknown", reason: stderr.trim() === "" ? `it exited with ${code ?? "a signal"}` : stderr.trim() };
  } catch (error) {
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** DSH's own switch for the mode every new session starts in; its preset writes that down as if the session had chosen it. */
const MODE = "DSH_PERMISSION_MODE";

/** Without a word from the person about Tack, their word about Codex counts: sessions start without a sandbox where Codex is configured to work without one. */
export function followCodexConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env[MODE] === undefined && codexUnsandboxed(env)) env[MODE] = "danger-full-access";
}

/** Whether this Tack was started to work without a sandbox. */
export const unsandboxed = (env: NodeJS.ProcessEnv = process.env): boolean => env[MODE] === "danger-full-access";

let probed: Promise<SandboxProbe> | undefined;

/** Refuses an agent that may only read where nothing could hold it to that and it could run no command. Asked once; a check that did not run is asked again and stops nobody. */
export async function needSandbox(probe: () => Promise<SandboxProbe> = () => probeSandbox(codexBinary())): Promise<void> {
  const answer = await (probed ??= probe());
  if (answer.state === "unknown") probed = undefined;
  if (answer.state === "refused") throw new Error(`this machine refuses Codex's sandbox, and without it an agent that may only read can run no command (Spur's go without it when its row tack-spur says sandboxReaders: false): ${answer.reason}`);
}
