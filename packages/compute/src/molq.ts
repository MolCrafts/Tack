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
  error?: { kind?: string; message?: string } & Record<string, unknown>;
}

export type MolqRunner = (config: ComputeConfig, args: readonly string[], timeoutMs: number) => Promise<MolqReply>;

/** Parse the last JSON object molq printed. */
export function parseReply(stdout: string, failure?: string): MolqReply {
  const line = stdout.trim().split("\n").filter((text) => text.trim().startsWith("{")).at(-1);
  let parsed: { result?: unknown; error?: { data?: Record<string, unknown>; message?: string } } = {};
  try {
    if (line !== undefined) parsed = JSON.parse(line) as typeof parsed;
  } catch {
    parsed = {};
  }
  if (parsed.result !== undefined && parsed.error === undefined) return { ok: true, result: parsed.result as Record<string, unknown> };
  const data = parsed.error?.data ?? {};
  return { ok: false, error: { ...data, message: (data.message as string | undefined) ?? parsed.error?.message ?? failure ?? "molq printed no result" } };
}

export const execMolq: MolqRunner = (config, args, timeoutMs) =>
  new Promise((settle) => {
    execFile(config.molq, [...args, "--json"], { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      settle(parseReply(`${stdout}`, `molq ${args.slice(0, 2).join(" ")} failed: ${error?.message ?? ""} ${`${stderr}`.slice(-1500)}`.trim()));
    });
  });

/** `molq-image <args>` (no `--json`: it always prints one JSON object). */
export const execMolqImage: MolqRunner = (config, args, timeoutMs) =>
  new Promise((settle) => {
    execFile(config.molqImage, [...args], { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      const reply = parseReply(`${stdout}`, `molq-image ${args[0] ?? ""} failed: ${error?.message ?? ""} ${`${stderr}`.slice(-1500)}`.trim());
      if (reply.ok || stdout.trim() === "") return settle(reply);
      // molq-image prints its result bare, not as JSON-RPC.
      try {
        const line = `${stdout}`.trim().split("\n").filter((text) => text.trim().startsWith("{")).at(-1);
        const value = JSON.parse(line ?? "") as Record<string, unknown>;
        settle(error === null ? { ok: true, result: value } : { ok: false, error: { message: String(value.error ?? value.message ?? error.message), ...value } });
      } catch {
        settle(reply);
      }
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
    private readonly imageRunner: MolqRunner = execMolqImage,
  ) {}

  /** `molq-image plan|prepare|resolve` for the default cluster, with the one preparer molq has installed. */
  async image(action: "plan" | "prepare" | "resolve", input: { profile?: unknown; lock?: unknown; reference?: string }): Promise<MolqReply> {
    const config = this.config();
    const found = await this.imageRunner(config, ["list"], 60_000);
    if (!found.ok) return found;
    const preparers = (found.result?.preparers ?? []) as string[];
    if (preparers.length !== 1) return { ok: false, error: { message: `molq has ${preparers.length === 0 ? "no image preparer" : `several image preparers (${preparers.join(", ")})`}: images need exactly one` } };
    const cluster = await this.defaultCluster();
    const args = [action, "--preparer", preparers[0]!, ...(cluster === undefined ? [] : ["--target", cluster])];
    return withFiles((file) => {
      if (input.profile !== undefined) args.push("--profile", file("profile", input.profile));
      if (input.lock !== undefined) args.push("--lock", file("lock", input.lock));
      if (input.reference !== undefined) args.push("--reference", input.reference);
      return this.imageRunner(config, args, action === "plan" ? 600_000 : 7_200_000);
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

  logs(ref: Record<string, unknown>, stream: "stdout" | "stderr") {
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
