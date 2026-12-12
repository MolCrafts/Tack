/**
 * molq, Tack's only route to compute: `molq job ...` and `molq cluster ...`.
 * molq prints one JSON-RPC object per call; the platform behind the cluster
 * (Lavas) is molq's business. Big arguments travel as `@file`.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ComputeConfig, molqEnv } from "./config.js";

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
    execFile(config.molq, [...args, "--json"], { env: molqEnv(config), maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      settle(parseReply(`${stdout}`, `molq ${args.slice(0, 2).join(" ")} failed: ${error?.message ?? ""} ${`${stderr}`.slice(-1500)}`.trim()));
    });
  });

/** A JSON value as an `@file` argument under the run root. */
export function argFile(config: ComputeConfig, kind: string, value: unknown): string {
  const dir = join(config.runRoot, ".requests");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${kind}-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  return `@${path}`;
}

export class Molq {
  constructor(
    private readonly config: () => ComputeConfig,
    private readonly runner: MolqRunner = execMolq,
  ) {}

  private call(args: readonly string[], timeoutMs: number) {
    return this.runner(this.config(), args, timeoutMs);
  }

  submit(cluster: string, projectRoot: string, spec: Record<string, unknown>, requestKey: string) {
    return this.call(["job", "submit", cluster, "--project-root", projectRoot, "--spec", argFile(this.config(), "spec", spec), "--request-key", requestKey], 1_800_000);
  }

  status(ref: Record<string, unknown>) {
    return this.call(["job", "status", "--ref", argFile(this.config(), "ref", ref)], 300_000);
  }

  cancel(ref: Record<string, unknown>) {
    return this.call(["job", "cancel", "--ref", argFile(this.config(), "ref", ref)], 300_000);
  }

  logs(ref: Record<string, unknown>, stream: "stdout" | "stderr") {
    return this.call(["job", "logs", "--ref", argFile(this.config(), "ref", ref), "--stream", stream], 300_000);
  }

  clusterList() {
    return this.call(["cluster", "list"], 120_000);
  }

  clusterGet(name: string) {
    return this.call(["cluster", "get", name], 120_000);
  }

  clusterRegister(definition: Record<string, unknown>) {
    return this.call(["cluster", "register", "--definition", argFile(this.config(), "cluster", definition)], 120_000);
  }

  clusterUpdate(name: string, definition: Record<string, unknown>, revision: number) {
    return this.call(["cluster", "update", name, "--definition", argFile(this.config(), "cluster", definition), "--revision", String(revision)], 120_000);
  }
}
