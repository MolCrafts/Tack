/**
 * molq, as the plugin's only route to compute (spec §5): `molq job ...` for
 * jobs and `molq-image ...` for images. Both CLIs print one JSON object; the
 * platform behind the configured cluster is molq's business.
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { envFile, type TaskforgeConfig } from "./config.js";

export interface MolqReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { kind?: string; message?: string; context?: unknown } & Record<string, unknown>;
  raw: string;
}

function processEnv(config: TaskforgeConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...config.processEnv };
  for (const file of config.processEnvFiles) Object.assign(env, envFile(file));
  return env;
}

function call(command: string, args: readonly string[], config: TaskforgeConfig, timeoutMs: number): Promise<MolqReply> {
  return new Promise((resolve) => {
    execFile(command, args, { env: processEnv(config), maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      const raw = `${stdout}`.trim();
      const line = raw.split("\n").filter((text) => text.trim().startsWith("{")).at(-1);
      let parsed: { result?: unknown; error?: unknown } = {};
      try {
        if (line !== undefined) parsed = JSON.parse(line) as typeof parsed;
      } catch {
        parsed = {};
      }
      const errorObject = parsed.error as { data?: Record<string, unknown>; message?: string } | undefined;
      const flatError = errorObject === undefined ? undefined : { ...(errorObject.data ?? {}), message: (errorObject.data?.message as string | undefined) ?? errorObject.message };
      if (parsed.result !== undefined && parsed.error === undefined) {
        resolve({ ok: true, result: parsed.result as Record<string, unknown>, raw });
        return;
      }
      resolve({
        ok: false,
        error: flatError ?? { message: `${command} ${args[0] ?? ""} ${args[1] ?? ""} failed: ${error?.message ?? ""} ${stderr.slice(-2000)} ${raw.slice(-2000)}`.trim() },
        raw,
      });
    });
  });
}

/** A JSON argument as an `@file` request file (keeps big specs off the command line). */
export function requestFile(config: TaskforgeConfig, kind: string, value: unknown): string {
  const dir = join(config.stateDir, "requests");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${kind}-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  return `@${path}`;
}

export function submitJob(config: TaskforgeConfig, projectRoot: string, spec: Record<string, unknown>, requestKey: string): Promise<MolqReply> {
  return call(config.molq, ["job", "submit", config.cluster, "--project-root", projectRoot, "--spec", requestFile(config, "spec", spec), "--request-key", requestKey, "--json"], config, 1_800_000);
}

export function jobStatus(config: TaskforgeConfig, ref: Record<string, unknown>): Promise<MolqReply> {
  return call(config.molq, ["job", "status", "--ref", requestFile(config, "ref", ref), "--json"], config, 900_000);
}

export function jobCancel(config: TaskforgeConfig, ref: Record<string, unknown>): Promise<MolqReply> {
  return call(config.molq, ["job", "cancel", "--ref", requestFile(config, "ref", ref), "--json"], config, 900_000);
}

export function jobLogs(config: TaskforgeConfig, ref: Record<string, unknown>, stream: "stdout" | "stderr"): Promise<MolqReply> {
  return call(config.molq, ["job", "logs", "--ref", requestFile(config, "ref", ref), "--stream", stream, "--json"], config, 300_000);
}

export function prepareImage(config: TaskforgeConfig, profile: Record<string, unknown>, lock?: Record<string, unknown>): Promise<MolqReply> {
  return call(config.molqImage, ["prepare", "--preparer", config.imagePreparer, "--target", config.cluster, "--profile", requestFile(config, "profile", profile), ...(lock ? ["--lock", requestFile(config, "lock", lock)] : [])], config, 7_200_000);
}

export function planImage(config: TaskforgeConfig, profile: Record<string, unknown>): Promise<MolqReply> {
  return call(config.molqImage, ["plan", "--preparer", config.imagePreparer, "--target", config.cluster, "--profile", requestFile(config, "profile", profile)], config, 600_000);
}

export function resolveImage(config: TaskforgeConfig, reference: string): Promise<MolqReply> {
  return call(config.molqImage, ["resolve", "--preparer", config.imagePreparer, "--target", config.cluster, "--reference", reference], config, 1_800_000);
}

/** A molq snapshot's state facts, from `job status` (or a snapshot list). */
export interface JobFacts {
  state: string;
  terminal: boolean;
  exitCode: number | null;
  cleanupVerified?: boolean;
  diagnostic?: unknown;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

/** `job status` answers `{snapshots: [one per ref]}`; `job submit` answers `{ref, snapshot}`. */
export function jobFacts(result: Record<string, unknown> | undefined): JobFacts | undefined {
  if (result === undefined) return undefined;
  const snapshots = result.snapshots as Record<string, unknown>[] | undefined;
  const job = (Array.isArray(snapshots) ? snapshots[0] : (result.snapshot as Record<string, unknown> | undefined)) ?? result;
  if (job === undefined) return undefined;
  const state = typeof job.state === "string" ? job.state : undefined;
  if (state === undefined) return undefined;
  const diagnostic = job.native_diagnostic as Record<string, unknown> | undefined;
  return {
    state,
    terminal: job.terminal === true || (job.terminal === undefined && TERMINAL.has(state)),
    exitCode: typeof job.exit_code === "number" ? job.exit_code : null,
    ...(typeof diagnostic?.cleanup_verified === "boolean" && { cleanupVerified: diagnostic.cleanup_verified }),
    ...(diagnostic !== undefined && { diagnostic }),
  };
}
