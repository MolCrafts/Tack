import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Deployment } from "../core/config.js";
import { command } from "../core/process.js";
import { digest } from "./gates.js";

interface Job {
  id: string;
  state: string;
  /** There once molq confirmed the submission; until then the job is `submitting`, and `unconfirmed` where molq was asked and did not say. */
  ref?: Record<string, unknown>;
  unconfirmed?: boolean;
  exitCode?: number | null;
  error?: string;
}
export interface Compute {
  submit(request: {
    label: string;
    projectRoot: string;
    plugin: string;
    sessionId: string;
    requestKey: string;
    argv: string[];
    cpus: number;
    env: Record<string, string>;
  }): Promise<Job>;
  get(id: string): Job | undefined;
  onChange(listener: (job: Job) => void): () => void;
  cancel(id: string): Promise<unknown>;
}

/** Wait on the existing compute ledger until it says the job ended; one that molq has not confirmed is settled there too. Register before re-reading to close the completion race. */
export async function waitForJob(service: Compute, job: Job, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let off = () => {};
    let settled = false;
    const finish = (failure?: string) => {
      if (settled) return;
      settled = true;
      off();
      signal.removeEventListener("abort", abort);
      if (failure) reject(new Error(failure));
      else resolve();
    };
    const abort = () => {
      void service.cancel(job.id).catch(() => {});
      finish("Compute cancelled");
    };
    const changed = (next: Job) => {
      if (job.id !== next.id) return;
      if (next.state === "completed" && (next.exitCode ?? 0) === 0) finish();
      else if (["failed", "cancelled", "lost", "completed"].includes(next.state))
        finish(next.error || "Compute " + next.state);
    };
    off = service.onChange(changed);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else changed(service.get(job.id) ?? job);
  });
}

/** Include every file, including interpreter scripts, reference data and adapter settings. */
export function treeHash(root: string): string {
  const paths: string[][] = [];
  function visit(relative: string) {
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(relative, name));
    } else if (stat.isFile()) {
      paths.push([relative, digest(readFileSync(path))]);
    } else throw new Error("Adapter tree contains a link or device");
  }
  visit("");
  if (!paths.some(([path]) => path === "evaluate")) throw new Error("Missing evaluator entry point");
  return digest(JSON.stringify(paths));
}

export interface Runtime {
  sessionId: string;
  runId: string;
  signal: AbortSignal;
  local: boolean;
  compute?: Compute;
  log(message: string): void;
}

export class Evaluator {
  readonly hash: string;
  private readonly dir: string;
  constructor(
    private config: Deployment,
    private runtime: Runtime,
  ) {
    this.hash = treeHash(config.evaluator);
    this.dir = join(config.labRoot, ".molab", "spur", runtime.runId);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  private check() {
    this.runtime.signal.throwIfAborted();
    if (treeHash(this.config.evaluator) !== this.hash) throw new Error("Evaluator changed during the run");
  }
  /** The commit and every tracked or new file that differs from it. */
  private async checkoutState(signal: AbortSignal): Promise<string> {
    const git = (...args: string[]) => command("git", ["--no-optional-locks", ...args], { cwd: this.config.checkout, signal });
    return (await git("rev-parse", "HEAD")) + (await git("status", "--porcelain=v2", "--untracked-files=all"));
  }
  async request<T>(op: "prepare" | "profile" | "measure" | "check", input: Record<string, unknown>): Promise<T> {
    this.check();
    const { local, compute, signal, sessionId, log } = this.runtime;
    const { evaluator, remote, checkout } = this.config;
    const id = randomUUID();
    const task = join(this.dir, id);
    mkdirSync(task, { mode: 0o700 });
    let result = join(task, "response.json");
    const inputs = join(task, "input");
    if (!local) mkdirSync(inputs, { mode: 0o700 });
    const request = join(local ? task : inputs, "request.json");
    const payload = { ...input, op, id, checkout, work: local ? this.dir : ".", evaluatorHash: this.hash };
    writeFileSync(request, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
    const program = join(evaluator, "evaluate");
    const limit = AbortSignal.any([signal, AbortSignal.timeout(2 * 60 * 60 * 1000)]);
    log("Independent " + op + " · " + (local ? "local" : "molq") + " · " + id);
    if (local) {
      // No parent API, tracker, credential or tool session variables in the build.
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: this.dir,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        OMP_NUM_THREADS: "1",
        OPENBLAS_NUM_THREADS: "1",
        MKL_NUM_THREADS: "1",
      };
      await command(program, [request, result], { cwd: task, signal: limit, env, timeout: 7200000 });
    } else {
      if (!compute || !remote) throw new Error("tackCompute service or remote settings unavailable");
      // The job sees the same storage at the same paths and may write there:
      // a job that changed what it measures does not count.
      const before = await this.checkoutState(limit);
      const job = await compute.submit({
        ...remote,
        projectRoot: task,
        env: { PYTHONDONTWRITEBYTECODE: "1" },
        label: "spur · " + op,
        sessionId,
        plugin: "@tack/spur",
        requestKey: id,
        argv: [program, request, "response.json"],
      });
      log("molq job " + job.id + (job.unconfirmed ? " · not confirmed by molq yet; Tack asks again" : ""));
      await waitForJob(compute, job, limit);
      if ((await this.checkoutState(limit)) !== before) throw new Error("Checkout changed during the job");
      if (readFileSync(request, "utf8") !== JSON.stringify(payload)) throw new Error("Request changed during the job");
      const ref = (compute.get(job.id) ?? job).ref?.run_id;
      if (typeof ref !== "string" || !/^[A-Za-z0-9][\w.-]*$/.test(ref))
        throw new Error("Invalid molq staging reference");
      result = join(task, ".molq", "jobs", ref, "response.json");
    }
    this.check();
    const file = lstatSync(result);
    if (!file.isFile() || file.size > 16 * 1024 * 1024) throw new Error("Invalid evaluator output file");
    const response = JSON.parse(readFileSync(result, "utf8"));
    if (response?.id !== id || response.op !== op || response.evaluatorHash !== this.hash)
      throw new Error("Stale evaluator response");
    return response as T;
  }
  /** Remove this run's evaluator scratch directory once the study has been sealed. */
  cleanup(): void {
    try {
      rmSync(this.dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; tack-tidy reclaims any directory that could not be removed immediately.
    }
  }
}
