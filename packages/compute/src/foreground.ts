/**
 * One command on a cluster, in the foreground: `tack compute run -- make`
 * behaves like `make` here, with the job's output, exit code and signals,
 * but runs (and queues for CPUs) over there. The directory it starts in must
 * exist there too, on storage both machines mount: output is read from the
 * job's own files. Such a job is over when its caller is, so it has no entry
 * in the ledger and its run directory is removed.
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { projectDir } from "@tack/devkit";
import type { ComputeConfig } from "./config.js";
import { loadConfig } from "./config.js";
import { Molq, type MolqRunner } from "./molq.js";
import { buildSpec, clusterOf } from "./spec.js";

/** What belongs to this machine or this login, and never travels. */
const LOCAL_ENV = /^(_|HOME|USER|LOGNAME|SHELL|SHLVL|TERM|TERM_.*|PWD|OLDPWD|HOSTNAME|DISPLAY|TMPDIR|MAIL|LS_COLORS|SSH_.*|XDG_.*|DBUS_.*|CODEX_.*|CLAUDE.*|TACK_.*|DSH_.*|npm_.*|NODE_.*|BASH_FUNC.*)$/;
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE/i;

/** The caller's environment as the job gets it: no secrets, nothing about this machine. */
export const portableEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[0]) && !LOCAL_ENV.test(entry[0]) && !SECRET_ENV.test(entry[0])));

export interface ForegroundRequest {
  cluster?: string;
  argv: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  name?: string;
  cpus?: number;
  memoryGib?: number;
  timeLimitSeconds?: number;
  /** What the command reads on its stdin. */
  input?: Buffer;
}

export interface ForegroundDeps {
  config: () => ComputeConfig;
  molq: Molq;
  out(data: Buffer): void;
  err(data: Buffer | string): void;
  signal: AbortSignal;
  sleep(ms: number): Promise<void>;
  /** The first and shortest pause between two looks at the job; five times that while it is queued. */
  pollMs?: number;
}

export interface ForegroundResult {
  exit: number;
  /** Seconds in the queue and running, by the cluster's clock. */
  queuedS: number;
  ranS: number;
}

/** stdin, when somebody gave the command one (a pipe or a file); a terminal, /dev/null or an inherited socket is none. */
export function pipedInput(fd = 0): Buffer | undefined {
  try {
    const stat = fstatSync(fd);
    return stat.isFIFO() || stat.isFile() ? readFileSync(fd) : undefined;
  } catch {
    return undefined;
  }
}

/** Copies what a growing file gained since the last call. */
function follow(path: string, sink: (data: Buffer) => void): () => void {
  let offset = 0;
  const chunk = Buffer.alloc(1 << 20);
  return () => {
    if (!existsSync(path)) return;
    const fd = openSync(path, "r");
    try {
      for (let read = readSync(fd, chunk, 0, chunk.length, offset); read > 0; read = readSync(fd, chunk, 0, chunk.length, offset)) {
        offset += read;
        sink(Buffer.from(chunk.subarray(0, read)));
      }
    } finally {
      closeSync(fd);
    }
  };
}

const seconds = (from: unknown, to: unknown) => (typeof from === "string" && typeof to === "string" ? Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000) : 0);

export async function runForeground(request: ForegroundRequest, deps: ForegroundDeps): Promise<ForegroundResult> {
  const config = deps.config();
  const cluster = clusterOf(config, request.cluster);
  if (cluster.container) throw new Error(`${cluster.name} runs jobs in containers; \`run\` needs a cluster whose jobs run on the machine itself`);
  const root = projectDir(request.cwd, "foreground", randomUUID().slice(0, 13));
  try {
    let argv = [...request.argv];
    if (request.input !== undefined) {
      const input = join(root, "stdin");
      writeFileSync(input, request.input, { mode: 0o600 });
      argv = ["bash", "-c", 'exec < "$0" && exec "$@"', input, ...argv];
    }
    const spec = buildSpec(
      {
        argv,
        cwd: request.cwd,
        env: portableEnv(request.env),
        name: (request.name ?? request.argv[0]!.split("/").at(-1)!).replace(/[^\w.-]+/gu, "-").replace(/^[^A-Za-z0-9]+/u, "").slice(0, 60) || "run",
        ...(request.cpus !== undefined && { cpus: request.cpus }),
        ...(request.memoryGib !== undefined && { memory_gib: request.memoryGib }),
        ...(request.timeLimitSeconds !== undefined && { time_limit_seconds: request.timeLimitSeconds }),
      },
      undefined,
      cluster,
    );
    const sent = await deps.molq.submit(cluster.name, root, spec, `tack-run-${randomUUID()}`);
    const ref = sent.result?.ref as Record<string, unknown> | undefined;
    if (!sent.ok || ref === undefined) throw new Error(`${cluster.name} did not take the job: ${sent.error?.message ?? "molq returned no ref"}`);
    const directory = join(root, ".molq", "jobs", String(ref.run_id));
    const drains = [follow(join(directory, "stdout"), deps.out), follow(join(directory, "stderr"), deps.err)];
    const drain = () => drains.forEach((copy) => copy());
    let told = false;
    let cancelled = false;
    let silent = 0;
    const shortest = deps.pollMs ?? 1000;
    let pause = shortest;
    const stopped = new Promise<void>((settle) => deps.signal.addEventListener("abort", () => settle(), { once: true }));
    for (;;) {
      await (deps.signal.aborted ? deps.sleep(pause) : Promise.race([deps.sleep(pause), stopped]));
      drain();
      if (deps.signal.aborted && !cancelled) {
        cancelled = (await deps.molq.cancel(ref)).ok;
      }
      const reply = await deps.molq.status(ref);
      const job = (reply.result?.snapshots as Record<string, unknown>[] | undefined)?.[0] ?? {};
      if (!reply.ok || job.state === undefined || job.state === "unknown") {
        // One lost answer says nothing about the job; five minutes of them do.
        silent += pause;
        if (silent >= 300_000) throw new Error(`${cluster.name} no longer knows the job: ${reply.error?.message ?? "state unknown"}`);
        continue;
      }
      silent = 0;
      // Every look starts a molq process: a job that waits hours for its CPUs is asked about less often.
      pause = job.state === "queued" ? Math.min(pause + shortest, 5 * shortest) : shortest;
      if (job.state === "queued" && !told) {
        told = true;
        deps.err(`tack compute: waiting for ${request.cpus ?? 4} free CPUs on ${cluster.name}\n`);
      }
      if (job.terminal !== true) continue;
      drain();
      if (!existsSync(directory)) deps.err(`tack compute: no output came back: ${request.cwd} is not on storage that ${cluster.name} mounts too\n`);
      if (job.state === "timed_out") deps.err(`tack compute: stopped after the time limit\n`);
      const exit = typeof job.exit_code === "number" ? job.exit_code : job.state === "succeeded" ? 0 : 1;
      return { exit, queuedS: Math.round(seconds(job.submitted_at, job.started_at)), ranS: Math.round(seconds(job.started_at, job.ended_at)) };
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** `runForeground` for a command line: this process's environment, stdin, output and signals. */
export async function foreground(request: Omit<ForegroundRequest, "env" | "input">, runner?: MolqRunner): Promise<ForegroundResult> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.on("SIGINT", abort).on("SIGTERM", abort);
  const input = pipedInput();
  try {
    return await runForeground(
      { ...request, env: process.env, ...(input !== undefined && { input }) },
      { config: () => loadConfig(), molq: new Molq(() => loadConfig(), runner), out: (data) => process.stdout.write(data), err: (data) => process.stderr.write(data), signal: stop.signal, sleep: (ms) => new Promise((next) => setTimeout(next, ms)) },
    );
  } finally {
    process.off("SIGINT", abort).off("SIGTERM", abort);
  }
}
