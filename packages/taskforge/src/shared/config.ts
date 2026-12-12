/**
 * The taskforge plugin's configuration. Everything about the compute platform
 * lives here (a molq cluster name, files whose variables molq's process needs,
 * the jobs' network environment), never in the plugin's code: the plugin only
 * speaks molq's generic job and image interfaces (spec §5, Q1).
 *
 * Read from the plugin config, else the JSON file named by
 * `$TACK_TASKFORGE_CONFIG`, else `~/.tack/taskforge.json`.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@tack/harness";

/**
 * The model account a session or the solver runs on. Either a wagent account
 * id (`wagent`: endpoint and credential from wagent's registry; a subscription
 * account means the CLI's own login), or explicit `endpoints` + `tokenFile`.
 * Switching accounts is done by changing this in the config.
 */
export interface AccountRef {
  wagent?: string;
  /** Name for logs (explicit form). */
  id?: string;
  /** Base URL per harness: `codex` (OpenAI Responses, `…/v1`), `claude-code` (Anthropic Messages). */
  endpoints?: Record<string, string>;
  /** Private file holding the token: the whole file, or the `tokenVar` line of a KEY=VALUE file. */
  tokenFile?: string;
  tokenVar?: string;
  authHeader?: "bearer" | "x-api-key";
  /** An internal gateway (Claude Code gateway compatibility switches). */
  gateway?: boolean;
}

export interface SolverConfig {
  /** Harness of the blind solver (an official CLI run inside the job). */
  harness: string;
  model: string;
  effort?: string;
  /** The account solver jobs run on (read at each submission); without it, `provider` + `secretEnvFiles`. */
  account?: AccountRef;
  provider: ModelProvider;
  /** KEY=VALUE files holding the provider's secret (read at submit time, never recorded). */
  secretEnvFiles: string[];
  /** Host paths of self-contained CLI binaries staged into the job, by CLI name (`codex`, `claude`). */
  cliBinaries: Record<string, string>;
  /** A CA bundle staged into the job for the model endpoint (optional). */
  caFile?: string;
  /** Extra environment for solver jobs (merged over `jobEnv`). */
  env: Record<string, string>;
}

export interface TaskforgeConfig {
  /** Where the plugin keeps its job records and notices. */
  stateDir: string;
  /** molq's job CLI. */
  molq: string;
  /** molq's image CLI (`molq-image`). */
  molqImage: string;
  /** molq cluster every job goes to. */
  cluster: string;
  /** molq image preparer that builds and resolves images for that cluster. */
  imagePreparer: string;
  /** KEY=VALUE files whose variables molq's own process needs (never passed to jobs). */
  processEnvFiles: string[];
  /** Extra variables for molq's process. */
  processEnv: Record<string, string>;
  /** Environment every job gets (e.g. the machine's egress proxy). */
  jobEnv: Record<string, string>;
  /** Image for computations that name none (digest-pinned). */
  defaultImage: string;
  /**
   * Network facts for image builds, told to the author with taskforge_image: build
   * steps get no environment of their own, so a Dockerfile that needs the
   * network sets these variables itself (e.g. the egress proxy); `packageIndex`
   * is the Python package index reachable from builds and jobs.
   */
  imageBuild: { env: Record<string, string>; packageIndex?: string };
  solver: SolverConfig;
  /** The account the controller session runs on; absent: the harness CLI's own login. The batch runner follows changes. */
  controllerAccount?: AccountRef;
  /** A Python with Harbor installed, for ATIF conversion and validation. */
  harborPython: string;
  /** Seconds between job-watcher passes. */
  watchSeconds: number;
  /** Blind score at or above which a question counts as solved (unless the task sets its own). */
  blindThreshold: number;
}

export function tackHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.TACK_HOME?.trim() || join(homedir(), ".tack");
}

export const DEFAULTS: TaskforgeConfig = {
  stateDir: join(tackHome(), "question"),
  molq: "molq",
  molqImage: "molq-image",
  cluster: "default",
  imagePreparer: "default",
  processEnvFiles: [],
  processEnv: {},
  jobEnv: {},
  defaultImage: "",
  imageBuild: { env: {} },
  solver: { harness: "codex", model: "", provider: { baseUrl: "", apiKeyEnv: "" }, secretEnvFiles: [], cliBinaries: {}, env: {} },
  harborPython: join(tackHome(), "harbor-venv", "bin", "python"),
  watchSeconds: 30,
  blindThreshold: 0.6,
};

type Raw = Record<string, unknown>;

function record(value: unknown): Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : {};
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
}

function strings(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : fallback;
}

function stringMap(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value)).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function expand(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function accountRef(raw: unknown): AccountRef | undefined {
  const value = record(raw);
  if (Object.keys(value).length === 0) return undefined;
  return {
    ...(typeof value.wagent === "string" && value.wagent !== "" && { wagent: value.wagent }),
    ...(typeof value.id === "string" && { id: value.id }),
    ...(Object.keys(record(value.endpoints)).length > 0 && { endpoints: stringMap(value.endpoints) }),
    ...(typeof value.tokenFile === "string" && { tokenFile: expand(value.tokenFile) }),
    ...(typeof value.tokenVar === "string" && { tokenVar: value.tokenVar }),
    ...((value.authHeader === "bearer" || value.authHeader === "x-api-key") && { authHeader: value.authHeader }),
    ...(typeof value.gateway === "boolean" && { gateway: value.gateway }),
  };
}

export function parseConfig(raw: unknown): TaskforgeConfig {
  const value = record(raw);
  const solver = record(value.solver);
  const provider = record(solver.provider);
  const number = (input: unknown, fallback: number) => (typeof input === "number" && Number.isFinite(input) && input > 0 ? input : fallback);
  return {
    stateDir: expand(text(value.stateDir, DEFAULTS.stateDir)),
    molq: expand(text(value.molq, DEFAULTS.molq)),
    molqImage: expand(text(value.molqImage, DEFAULTS.molqImage)),
    cluster: text(value.cluster, DEFAULTS.cluster),
    imagePreparer: text(value.imagePreparer, DEFAULTS.imagePreparer),
    processEnvFiles: strings(value.processEnvFiles, []).map(expand),
    processEnv: stringMap(value.processEnv),
    jobEnv: stringMap(value.jobEnv),
    defaultImage: text(value.defaultImage, DEFAULTS.defaultImage),
    imageBuild: {
      env: stringMap(record(value.imageBuild).env),
      ...(typeof record(value.imageBuild).packageIndex === "string" && { packageIndex: record(value.imageBuild).packageIndex as string }),
    },
    solver: {
      harness: text(solver.harness, DEFAULTS.solver.harness),
      model: text(solver.model, ""),
      ...(accountRef(solver.account) !== undefined && { account: accountRef(solver.account)! }),
      ...(typeof solver.effort === "string" && { effort: solver.effort }),
      provider: { baseUrl: text(provider.baseUrl, ""), apiKeyEnv: text(provider.apiKeyEnv, ""), ...(provider.wireApi === "chat" || provider.wireApi === "responses" ? { wireApi: provider.wireApi } : {}) },
      secretEnvFiles: strings(solver.secretEnvFiles, []).map(expand),
      cliBinaries: Object.fromEntries(Object.entries(stringMap(solver.cliBinaries)).map(([name, path]) => [name, expand(path)])),
      ...(typeof solver.caFile === "string" && { caFile: expand(solver.caFile) }),
      env: stringMap(solver.env),
    },
    ...(accountRef(value.controllerAccount) !== undefined && { controllerAccount: accountRef(value.controllerAccount)! }),
    harborPython: expand(text(value.harborPython, DEFAULTS.harborPython)),
    watchSeconds: number(value.watchSeconds, DEFAULTS.watchSeconds),
    blindThreshold: number(value.blindThreshold, DEFAULTS.blindThreshold),
  };
}

/** The configuration: plugin config when given, else the config file. */
export function loadConfig(pluginConfig?: unknown, env: NodeJS.ProcessEnv = process.env): TaskforgeConfig {
  if (pluginConfig !== undefined && pluginConfig !== null && Object.keys(record(pluginConfig)).length > 0) return parseConfig(pluginConfig);
  const path = env.TACK_TASKFORGE_CONFIG?.trim() || join(tackHome(env), "taskforge.json");
  return parseConfig(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
}

/** KEY=VALUE lines (optionally `export`, optionally quoted). */
export function envFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match === null) continue;
    values[match[1]!] = match[2]!.trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return values;
}
