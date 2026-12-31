/**
 * Child processes, run one way everywhere: argv only (a caller that wants a
 * shell names it), its own process group, a timeout, an abort signal and
 * bounded output. A timeout or an abort ends the whole group, so what a
 * command started goes with it: SIGTERM first (git removes its lock files on
 * it), SIGKILL when the program exits or after a moment.
 *
 * The result is ready when the program itself exits. A daemon it leaves behind
 * keeps the output pipes open; it is not waited for and not killed.
 */
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

export interface ProcessOptions {
  cwd: string;
  /** Default: this process's environment. */
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Characters kept of each stream (default 1,000,000): the head of stdout, the tail of stderr. */
  maxOutput?: number;
  /** Told every piece of both streams as it comes, whatever `maxOutput` keeps: a log file, a parser of lines. */
  onOutput?: (text: string, stream: "stdout" | "stderr") => void;
  /** Stop the program when its stdout exceeds `maxOutput`, instead of dropping the rest. */
  killOnOverflow?: boolean;
}

export interface ProcessResult {
  /** The exit code; null when a signal ended it. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why it was killed here, when it was. */
  stopped?: "aborted" | "timeout" | "overflow";
}

/** After the program exits its last output may still be in the pipes: read until they are quiet this long, but no longer than the limit. */
const QUIET_MS = 100;
const DRAIN_LIMIT_MS = 2_000;
/** From SIGTERM to SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** Run a program to its end. Rejects when it cannot start, or with the signal's reason when that is already aborted. */
export function runProcess(argv: readonly string[], options: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const [program, ...args] = argv;
    if (program === undefined) throw new Error("runProcess: empty argv");
    const { signal, maxOutput = 1_000_000 } = options;
    signal?.throwIfAborted();
    const grouped = process.platform !== "win32";
    const child = spawn(program, args, { cwd: options.cwd, env: options.env ?? process.env, detached: grouped, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    let received = 0;
    let stopped: ProcessResult["stopped"];
    let drain: NodeJS.Timeout | undefined;
    let finished = false;

    let force: NodeJS.Timeout | undefined;
    const send = (name: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        if (grouped) process.kill(-child.pid, name);
        else child.kill(name);
      } catch {
        // It has already exited.
      }
    };
    const kill = (why: NonNullable<ProcessResult["stopped"]>): void => {
      if (stopped !== undefined) return;
      stopped = why;
      send("SIGTERM");
      force = setTimeout(() => send("SIGKILL"), KILL_GRACE_MS);
    };
    const onAbort = (): void => kill("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => kill("timeout"), options.timeoutMs);

    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      received += text.length;
      options.onOutput?.(text, "stdout");
      if (stdout.length + text.length > maxOutput && options.killOnOverflow === true) kill("overflow");
      stdout = (stdout + text).slice(0, maxOutput);
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      received += text.length;
      options.onOutput?.(text, "stderr");
      stderr = (stderr + text).slice(-maxOutput);
    });
    // A program that exits without reading its input closes the pipe; its exit is the result.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");

    const cleanUp = (): void => {
      clearTimeout(timer);
      clearTimeout(drain);
      clearTimeout(force);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (code: number | null): void => {
      if (finished) return;
      finished = true;
      cleanUp();
      // A daemon may still hold these: keep reading (a closed pipe would kill it), keep nothing, and do not stay alive for it.
      for (const stream of [child.stdout, child.stderr] as (Readable & { unref?: () => void })[]) {
        stream.removeAllListeners("data");
        stream.resume();
        stream.unref?.();
      }
      resolve({ code, stdout, stderr, ...(stopped !== undefined && { stopped }) });
    };
    child.on("error", (error) => {
      cleanUp();
      reject(error);
    });
    child.on("close", finish);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (stopped !== undefined) send("SIGKILL"); // what it started and did not end with it
      const limit = Date.now() + DRAIN_LIMIT_MS;
      const wait = (): void => {
        const before = received;
        // setImmediate: after a blocked event loop the timer is due before the pipes were read once more.
        drain = setTimeout(() => setImmediate(() => {
          if (received === before || Date.now() > limit) finish(code);
          else wait();
        }), QUIET_MS);
      };
      wait();
    });
  });
}
