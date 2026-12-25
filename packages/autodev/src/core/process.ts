import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";

/** Host commands use argv only. Bound diagnostics and stop the full build tree on cancellation. */
export function command(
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
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(program, argv, { cwd: options.cwd, env: options.env, detached: grouped, stdio: "pipe" });
    let output = "";
    let error = "";
    let stopped = "";
    const kill = (reason: string) => {
      stopped = reason;
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
    };
    const abort = () => kill("cancelled");
    options.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => kill("timed out"), options.timeout ?? 120000);
    child.stdout.setEncoding("utf8").on("data", (s: string) => {
      output += s;
      if (output.length > 8 * 1024 * 1024) kill("output exceeded limit");
    });
    child.stderr.setEncoding("utf8").on("data", (s: string) => {
      error = (error + s).slice(-4096);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      if (code === 0 && !stopped) resolve(output);
      else
        reject(
          new Error(
            program.split("/").pop() +
              " " +
              (stopped || "failed") +
              " " +
              error.replace(/https?:\/\/\S+@/g, "[redacted]@").trim(),
          ),
        );
    });
  });
}

/** Only retry idempotent reads on transient transport errors. */
export async function readRemote<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (
        i >= 2 ||
        !/handshake|connection reset|could not resolve|timed? ?out|ECONNRESET|EOF|HTTP 50[0234]/i.test(String(error))
      )
        throw error;
      await delay(750 * (i + 1), undefined, { signal });
    }
  }
}
