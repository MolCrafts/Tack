/**
 * The one compute configuration: `$TACK_HOME/compute.json` (or
 * `$TACK_COMPUTE_CONFIG`), with the plugin row's config over it. Re-read on
 * every use, so `tack compute register` takes effect without a restart.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

export const ComputeConfigSchema = z.object({
  /** The molq executable. */
  molq: z.string().min(1).default("molq"),
  /** molq-image, for image preparation. */
  molqImage: z.string().min(1).default("molq-image"),
  /** The registered molq cluster a job goes to when it names none. */
  cluster: z.string().min(1).optional(),
  /** The cluster's definition file, for `tack compute register`. */
  definition: z.string().min(1).optional(),
  /** Every cluster registered here, by name; a job names one of them, or goes to `cluster`. */
  clusters: z.record(z.string(), z.object({ definition: z.string().min(1), scheduler: z.string().min(1) })).default({}),
  /** Image a job runs in when it names none (repo@sha256:...). */
  defaultImage: z.string().min(1).optional(),
  /** molq-image preparer name. */
  imagePreparer: z.string().min(1).optional(),
  /** Where run directories (molq project roots) are made for jobs that name none. */
  runRoot: z.string().min(1).optional(),
  /** Extra environment for molq (scheduler keys such as LAVAS_API_KEY), and KEY=VALUE files to read it from. */
  env: z.record(z.string(), z.string()).default({}),
  envFiles: z.array(z.string()).default([]),
  /** Most jobs submitted and unfinished at once, by cluster name. Further ones wait here, oldest first; a cluster not named has no limit. */
  maxLive: z.record(z.string(), z.number().int().min(1)).default({}),
  /** How often unfinished jobs are polled. */
  pollMs: z.number().int().min(1000).default(30_000),
});

export type ComputeConfig = z.infer<typeof ComputeConfigSchema> & { home: string; runRoot: string; path: string };

export function tackHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.TACK_HOME ?? join(homedir(), ".tack");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TACK_COMPUTE_CONFIG ?? join(tackHome(env), "compute.json");
}

export function readConfigFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path} must hold a JSON object`);
  return value as Record<string, unknown>;
}

export function loadConfig(overrides: unknown = {}, env: NodeJS.ProcessEnv = process.env): ComputeConfig {
  const path = configPath(env);
  const merged = { ...readConfigFile(path), ...(typeof overrides === "object" && overrides !== null ? (overrides as Record<string, unknown>) : {}) };
  const parsed = ComputeConfigSchema.parse(merged);
  const home = tackHome(env);
  const runRoot = parsed.runRoot === undefined ? join(home, "compute", "runs") : isAbsolute(parsed.runRoot) ? parsed.runRoot : resolve(home, parsed.runRoot);
  return { ...parsed, home, runRoot, path };
}

/** KEY=VALUE lines (`#` comments, optional `export `, optional quotes). */
export function envFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim().replace(/^export\s+/u, "");
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^(['"])(.*)\1$/u, "$2");
  }
  return out;
}

export function molqEnv(config: ComputeConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const file of config.envFiles) Object.assign(env, envFile(file));
  return { ...env, ...config.env };
}
