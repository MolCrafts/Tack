/**
 * molq, Tack's only route to compute: `molq job ...` and `molq cluster ...`.
 * molq prints one JSON-RPC object per call; the platform behind the cluster
 * (Lavas) is molq's business. Big arguments travel as `@file`, and the file
 * is gone when the call is.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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

/** `molq-image <args>` (no `--json`: it always prints one JSON object). */
export const execMolqImage: MolqRunner = (config, args, timeoutMs) =>
  new Promise((settle) => {
    execFile(config.molqImage, [...args], { env: molqEnv(config), maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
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

/** `run` with JSON values as `@file` arguments under the run root, removed when it settles: molq keeps what it needs. */
async function withFiles<T>(config: ComputeConfig, run: (file: (kind: string, value: unknown) => string) => Promise<T>): Promise<T> {
  const dir = join(config.runRoot, ".requests");
  const written: string[] = [];
  try {
    return await run((kind, value) => {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${kind}-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
      written.push(path);
      writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
      return `@${path}`;
    });
  } finally {
    for (const path of written) rmSync(path, { force: true });
  }
}

export class Molq {
  constructor(
    private readonly config: () => ComputeConfig,
    private readonly runner: MolqRunner = execMolq,
    private readonly imageRunner: MolqRunner = execMolqImage,
  ) {}

  /** `molq-image plan|prepare|resolve` against the registered cluster with the configured preparer. */
  image(action: "plan" | "prepare" | "resolve", input: { profile?: unknown; lock?: unknown; reference?: string }) {
    const config = this.config();
    if (config.cluster === undefined || config.imagePreparer === undefined) {
      return Promise.resolve<MolqReply>({ ok: false, error: { message: `images need cluster and imagePreparer in ${config.path} (run \`tack compute register\`)` } });
    }
    const args = [action, "--preparer", config.imagePreparer, "--target", config.cluster];
    return withFiles(config, (file) => {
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
    return withFiles(this.config(), (file) => this.call(["job", "submit", cluster, "--project-root", projectRoot, "--spec", file("spec", spec), "--request-key", requestKey], 1_800_000));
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

  clusterList() {
    return this.call(["cluster", "list"], 120_000);
  }

  clusterGet(name: string) {
    return this.call(["cluster", "get", name], 120_000);
  }

  clusterRegister(definition: Record<string, unknown>) {
    return withFiles(this.config(), (file) => this.call(["cluster", "register", "--definition", file("cluster", definition)], 120_000));
  }

  clusterUpdate(name: string, definition: Record<string, unknown>, revision: number) {
    return withFiles(this.config(), (file) => this.call(["cluster", "update", name, "--definition", file("cluster", definition), "--revision", String(revision)], 120_000));
  }
}
