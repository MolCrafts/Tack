/** Small child-process helpers: argv-only (no shell) unless a hook asks for one. */
import { spawn } from "node:child_process";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function exec(argv: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string; signal?: AbortSignal }): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    if (cmd === undefined) return reject(new Error("exec: empty argv"));
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"], signal: options.signal });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (s: string, add: string): string => (s.length > 1_000_000 ? s : s + add);
    child.stdout.on("data", (d: Buffer) => (stdout = cap(stdout, d.toString())));
    child.stderr.on("data", (d: Buffer) => (stderr = cap(stderr, d.toString())));
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    // A command that exits without reading its input closes the pipe; its exit is the result.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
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
