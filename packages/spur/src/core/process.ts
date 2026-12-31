import { basename } from "node:path";
import { runProcess } from "@tack/devkit";

const STOPPED = { aborted: "cancelled", timeout: "timed out", overflow: "output exceeded limit" };

/** Runs a program (argv only) and returns its output; cancelled, all that it started ends with it. */
export async function command(
  program: string,
  argv: string[],
  { timeout = 120_000, ...options }: { cwd: string; signal: AbortSignal; env?: NodeJS.ProcessEnv; input?: string; timeout?: number },
): Promise<string> {
  const { code, stdout, stderr, stopped } = await runProcess([program, ...argv], { ...options, timeoutMs: timeout, maxOutput: 8 * 1024 * 1024, killOnOverflow: true });
  if (code === 0 && stopped === undefined) return stdout;
  throw new Error(`${basename(program)} ${stopped ? STOPPED[stopped] : "failed"} ${stderr.slice(-4096).replace(/https?:\/\/\S+@/g, "[redacted]@").trim()}`);
}
