import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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

const TRANSIENT = /handshake|connection reset|could not resolve|timed? ?out|ECONNRESET|EOF|HTTP 50[0234]|too slow|RPC failed|TLS connection|hung up/i;

/** Three tries where the network fails; only for what may be done twice, such as reads. */
export async function readRemote<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let i = 1; ; i++) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (i === 3 || !TRANSIENT.test(String(error))) throw error;
      await delay(750 * i, undefined, { signal });
    }
  }
}
