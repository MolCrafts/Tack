/**
 * molq, Tack's only route to compute. molq prints one JSON-RPC object per
 * call; clusters, accounts, limits and queues are its business. Big arguments
 * travel as `@file`, and the file is gone when the call is.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputeConfig } from "./config.js";

export interface MolqReply {
  ok: boolean;
  result?: Record<string, unknown>;
  /** `outcome` (molq's word): "not_applied" when nothing was done, "unknown" when it may have been. */
  error?: { kind?: string; message?: string; outcome?: string } & Record<string, unknown>;
}

/** Refusals that are about reaching molq or the cluster now, not about the job. */
const PASSING = new Set(["RUNTIME_UNAVAILABLE", "TRANSPORT_UNAVAILABLE", "SCHEDULER_UNAVAILABLE", "CONNECTION_TIMEOUT", "STATE_BUSY", "AUTH_REQUIRED"]);

/**
 * Whether a failed submission may still have reached the cluster. Once one is
 * in doubt (`open`), only an answer about the job itself settles it: that molq
 * cannot be asked now says nothing about the first time.
 */
export function undecided({ error }: MolqReply, open = false): boolean {
  if (error?.outcome === "unknown" || error?.kind === "OUTCOME_UNKNOWN") return true;
  return open && (error?.kind === undefined || PASSING.has(error.kind));
}

/** molq says it has no such job: another registry, a removed cluster, a native id that is another job's now. */
export const unknownJob = (error: MolqReply["error"]): boolean => ["REGISTRY_MISMATCH", "CLUSTER_NOT_FOUND", "JOB_IDENTITY_MISMATCH"].includes(error?.kind ?? "");

export type MolqRunner = (config: ComputeConfig, args: readonly string[], timeoutMs: number) => Promise<MolqReply>;

/** Parse the last JSON object molq printed. Without one nobody knows what it did. */
export function parseReply(stdout: string, failure?: string): MolqReply {
  const line = stdout.trim().split("\n").filter((text) => text.trim().startsWith("{")).at(-1);
  let parsed: { result?: unknown; error?: { data?: Record<string, unknown>; message?: string } } = {};
  try {
    if (line !== undefined) parsed = JSON.parse(line) as typeof parsed;
  } catch {
    parsed = {};
  }
  if (parsed.result !== undefined && parsed.error === undefined) return { ok: true, result: parsed.result as Record<string, unknown> };
  if (parsed.error === undefined) return { ok: false, error: { message: failure ?? "molq printed no result", outcome: "unknown" } };
  const data = parsed.error.data ?? {};
  return { ok: false, error: { ...data, message: (data.message as string | undefined) ?? parsed.error.message ?? failure ?? "molq failed" } };
}

export const execMolq: MolqRunner = (config, args, timeoutMs) =>
  new Promise((settle) => {
    execFile(config.molq, [...args, "--json"], { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      // It never ran, so it did nothing.
      if (error !== null && typeof error.code === "string" && ["ENOENT", "EACCES", "E2BIG"].includes(error.code)) return settle({ ok: false, error: { message: `cannot run ${config.molq}: ${error.message}`, outcome: "not_applied" } });
      settle(parseReply(`${stdout}`, `molq ${args.slice(0, 2).join(" ")} failed: ${error?.message ?? ""} ${`${stderr}`.slice(-1500)}`.trim()));
    });
  });

/** `run` with JSON values as `@file` arguments in a temporary directory, removed when it settles: molq keeps what it needs. */
async function withFiles<T>(run: (file: (kind: string, value: unknown) => string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "tack-molq-"));
  try {
    return await run((kind, value) => {
      const path = join(dir, `${kind}.json`);
      writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
      return `@${path}`;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What an agent's shell needs to use molq here. */
export interface MolqClient {
  /** How every molq command starts. */
  command: string;
  /** Where a job goes when nothing else is said: molq's `default_cluster`. */
  cluster?: string;
}

export async function molqClient(config: ComputeConfig, runner: MolqRunner = execMolq): Promise<MolqClient> {
  // A run without remote jobs needs no molq, so its absence is no error here.
  const cluster = await new Molq(() => config, runner).defaultCluster().catch(() => undefined);
  return { command: config.molq, ...(cluster !== undefined && { cluster }) };
}

export class Molq {
  constructor(
    private readonly config: () => ComputeConfig,
    private readonly runner: MolqRunner = execMolq,
  ) {}

  /** `molq image plan|build|resolve`: the cluster names the program that makes its images. */
  image(cluster: string, action: "plan" | "build" | "resolve", input: { profile?: unknown; lock?: unknown; reference?: string }): Promise<MolqReply> {
    return withFiles((file) => {
      const args = ["image", action, cluster];
      if (input.reference !== undefined) args.push(input.reference);
      if (input.profile !== undefined) args.push("--profile", file("profile", input.profile));
      if (input.lock !== undefined) args.push("--lock", file("lock", input.lock));
      return this.call(args, action === "plan" ? 600_000 : 7_200_000);
    });
  }

  private call(args: readonly string[], timeoutMs: number) {
    return this.runner(this.config(), args, timeoutMs);
  }

  submit(cluster: string, projectRoot: string, spec: Record<string, unknown>, requestKey: string) {
    return withFiles((file) => this.call(["job", "submit", cluster, "--project-root", projectRoot, "--spec", file("spec", spec), "--request-key", requestKey], 1_800_000));
  }

  // A ref is a few hundred bytes, asked for on every poll: it goes on the command line.
  status(ref: Record<string, unknown>) {
    return this.call(["job", "status", "--ref", JSON.stringify(ref)], 60_000);
  }

  cancel(ref: Record<string, unknown>) {
    return this.call(["job", "cancel", "--ref", JSON.stringify(ref)], 300_000);
  }

  logs(ref: Record<string, unknown>, stream: "stdout" | "stderr" | "gpu" | "watchdog") {
    return this.call(["job", "logs", "--ref", JSON.stringify(ref), "--stream", stream], 300_000);
  }

  private setting(key: string) {
    return this.call(["rpc", "config.get", "--params", JSON.stringify({ key })], 60_000);
  }

  /** molq's `default_cluster`: where a job goes that names none. */
  async defaultCluster(): Promise<string | undefined> {
    const reply = await this.setting("default_cluster");
    if (!reply.ok) throw new Error(`molq did not say its default cluster: ${reply.error?.message ?? "?"}`);
    const value = reply.result?.value;
    return typeof value === "string" && value !== "" ? value : undefined;
  }

  /** The GPUs all jobs of this machine may use at once; what is above it waits in molq. */
  async setGpuBudget(value: number): Promise<void> {
    const reply = await this.call(["rpc", "config.set", "--params", JSON.stringify({ key: "gpu_budget", value })], 60_000);
    if (!reply.ok) throw new Error(`molq did not take gpu_budget ${value}: ${reply.error?.message ?? "?"}`);
  }

  /** How many jobs are in one state on a cluster. */
  async jobs(cluster: string, state: "running" | "queued"): Promise<number> {
    const reply = await this.call(["job", "list", cluster, "--state", state], 60_000);
    if (!reply.ok) throw new Error(`molq did not list the jobs of ${cluster}: ${reply.error?.message ?? "?"}`);
    return (reply.result!.snapshots as unknown[]).length;
  }

  /** How many cores and GiB molq gives out on each cluster that has a limit. */
  async capacities(): Promise<Map<string, { cpus: number; gpus: number; memoryGib?: number }>> {
    const reply = await this.call(["cluster", "list"], 60_000);
    if (!reply.ok) throw new Error(`molq did not list its clusters: ${reply.error?.message ?? "?"}`);
    const clusters = reply.result as unknown as { name: string; capacity?: { cpus: number; gpus?: number; memory_bytes?: string } }[];
    return new Map(clusters.flatMap(({ name, capacity }) => (capacity ? [[name, { cpus: capacity.cpus, gpus: capacity.gpus ?? 0, ...(capacity.memory_bytes !== undefined && { memoryGib: Math.floor(Number(capacity.memory_bytes) / 2 ** 30) }) }]] : [])));
  }

  /** What this machine's owner wrote down in molq, for an agent to read before it submits. */
  async preferences(): Promise<Record<string, unknown>> {
    const clusters = await this.call(["cluster", "list"], 60_000);
    if (!clusters.ok) throw new Error(`molq did not list its clusters: ${clusters.error?.message ?? "?"}`);
    const [defaultCluster, gpuBudget, cpuBudget, presets, projects] = await Promise.all([
      this.setting("default_cluster"), this.setting("gpu_budget"), this.setting("cpu_budget"),
      this.call(["preset", "list"], 60_000), this.call(["project", "list"], 60_000),
    ]);
    const shown = (clusters.result as unknown as { name: string; scheduler: string; defaults?: unknown; capacity?: unknown }[]).map(({ name, scheduler, defaults, capacity }) => ({ name, scheduler, defaults, capacity }));
    return { default_cluster: defaultCluster.result?.value, gpu_budget: gpuBudget.result?.value, cpu_budget: cpuBudget.result?.value, clusters: shown, presets: presets.result, projects: projects.result };
  }
}
