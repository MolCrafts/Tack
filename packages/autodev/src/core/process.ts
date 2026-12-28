import { setTimeout as delay } from "node:timers/promises";
import { runProcess } from "@tack/devkit";

const STOPPED = { aborted: "cancelled", timeout: "timed out", overflow: "output exceeded limit" };

/** Host commands use argv only. Bound diagnostics and stop the full build tree on cancellation. */
export async function command(
  program: string,
  argv: string[],
  options: {
    cwd: string;
    signal: AbortSignal;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeout?: number;
  },
): Promise<string> {
  const { timeout = 120000, ...rest } = options;
  const { code, stdout, stderr, stopped } = await runProcess([program, ...argv], { ...rest, timeoutMs: timeout, maxOutput: 8 * 1024 * 1024, killOnOverflow: true });
  if (code === 0 && stopped === undefined) return stdout;
  const why = stopped === undefined ? "failed" : STOPPED[stopped];
  throw new Error(`${program.split("/").pop()} ${why} ${stderr.slice(-4096).replace(/https?:\/\/\S+@/g, "[redacted]@").trim()}`);
}

/** Only retry what may be done twice, such as reads, on transient transport errors. */
export async function readRemote<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (
        i >= 2 ||
        !/handshake|connection reset|could not resolve|timed? ?out|ECONNRESET|EOF|HTTP 50[0234]|too slow|RPC failed|TLS connection|hung up/i.test(String(error))
      )
        throw error;
      await delay(750 * (i + 1), undefined, { signal });
    }
  }
}
