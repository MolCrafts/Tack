/**
 * What Tack itself has to know about compute: where the molq programs are, and
 * how often to look at a job. Clusters, accounts, limits and preferences are
 * molq's (`molq --help`); Tack asks molq and keeps none of them.
 * `$TACK_HOME/compute.json` holds these few keys, if they differ from the defaults.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const ComputeConfigSchema = z.strictObject({
  /** The molq executable. */
  molq: z.string().min(1).default("molq"),
  /** molq-image, for image preparation. */
  molqImage: z.string().min(1).default("molq-image"),
  /** How often unfinished jobs are polled. */
  pollMs: z.number().int().min(1000).default(30_000),
});

export type ComputeConfig = z.infer<typeof ComputeConfigSchema>;

export function tackHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.TACK_HOME ?? join(homedir(), ".tack");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TACK_COMPUTE_CONFIG ?? join(tackHome(env), "compute.json");
}

/** The file, with the plugin row's config over it; read again on every use. */
export function loadConfig(overrides: unknown = {}, env: NodeJS.ProcessEnv = process.env): ComputeConfig {
  const path = configPath(env);
  const file: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const parsed = ComputeConfigSchema.safeParse({ ...(file as object), ...(overrides as object) });
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)} (clusters, accounts and limits are set in molq, not here)`);
  return parsed.data;
}
