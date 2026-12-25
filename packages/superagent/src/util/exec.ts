/** Small child-process helpers over devkit's runner: argv-only (no shell) unless a hook asks for one. */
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

/** Run and require exit 0; the error names the command but never its credentials. */
export async function run(argv: readonly string[], options: Parameters<typeof exec>[1] & { redact?: string[] }): Promise<string> {
  const result = await exec(argv, options);
  if (result.code !== 0) {
    let shown = `${argv.join(" ")}: exit ${result.code}${result.timedOut ? " (timed out)" : ""}: ${result.stderr.trim() || result.stdout.trim()}`;
    for (const secret of options.redact ?? []) if (secret) shown = shown.replaceAll(secret, "***");
    throw new Error(shown.replace(/x-access-token:[^@\s]+@/g, "x-access-token:***@"));
  }
  return result.stdout;
}

/** Environment variables that carry GitHub credentials; never passed to workers or hooks. */
const CREDENTIAL_ENV = /^(SUPERAGENT_GITHUB_.*|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GITHUB_PAT|GH_PAT)$/;

/** The host environment minus credentials, plus `extra`. */
export function workerEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !CREDENTIAL_ENV.test(key)) out[key] = value;
  return { ...out, ...extra };
}
