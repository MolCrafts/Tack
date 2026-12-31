/** Child processes over devkit's runner: an abort says why, a failure says what failed without its secrets. */
import { type ProcessOptions, runProcess } from "@tack/devkit";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** An abort rejects with the signal's reason (which says why the attempt ends), not with a failed command. */
export async function exec(argv: readonly string[], options: Pick<ProcessOptions, "cwd" | "env" | "timeoutMs" | "input" | "signal">): Promise<ExecResult> {
  const { stopped, ...result } = await runProcess(argv, options);
  if (stopped === "aborted") options.signal?.throwIfAborted();
  return { ...result, timedOut: stopped === "timeout" };
}

/** Run and require exit 0. The error shows the command (as `shown`, when that says more) with every `redact` blanked. */
export async function run(argv: readonly string[], options: Parameters<typeof exec>[1] & { shown?: string; redact?: readonly string[] }): Promise<string> {
  const { shown = argv.join(" "), redact = [], ...rest } = options;
  const result = await exec(argv, rest);
  if (result.code === 0) return result.stdout;
  const said = `${shown}: exit ${result.code}${result.timedOut ? " (timed out)" : ""}: ${result.stderr.trim() || result.stdout.trim()}`;
  throw new Error(redact.reduce((text, secret) => text.replaceAll(secret, "***"), said));
}
