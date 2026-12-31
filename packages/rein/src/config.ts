/**
 * Plugin configuration (the `tack-rein` row's `config` in a profile
 * patch). Parsed by hand so the package needs no host schema library.
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * The GitHub bot, off unless `bot.enabled` is true. Rein itself, the subagent
 * that reviews and answers, is the `subagent-rein` row (../cordis.patch.yml).
 */
export interface BotConfig {
  /** Mirrors and checkouts when DSH has no workspace, and which session each task has. */
  stateDir: string;
  /** How hard the readers think. Their model is the `subagent-rein` row's. */
  effort: string;
  /**
   * Repositories the bot serves, as owner/name. Empty (the default) with an
   * App: every repository the App is installed on. What it watches in each is
   * the repository's own WORKFLOW.md (`watch:`).
   */
  repos: string[];
  /** A comment that contains this word addresses the bot. */
  trigger: string;
  /** Expected GitHub App login, checked against the installation and write receipts. */
  botLogin: string;
  /** A fixed token is only for development reads and Git. API writes require the App. */
  auth: "app" | "token";
  /**
   * Where the GitHub secrets come from: a file named here (read on every use,
   * so it can be rotated in place), else Tack's credential store
   * (`tack auth set REIN_GITHUB_…`).
   */
  github: GitHubSecrets;
  githubApiUrl: string;
  maxWorkers: number;
  /** Scheduler pass interval. */
  tickMs: number;
  /** Polling interval; 0 disables polling: the webhook alone reports, and nothing under a repository's `watch:` does. */
  pollIntervalMs: number;
  /** How often active tasks are compared with GitHub. */
  reconcileMs: number;
  /** A reader silent for this long is interrupted and retried. */
  stallTimeoutMs: number;
  maxRetryBackoffMs: number;
  /** Consecutive failed attempts before a task is blocked for a person. */
  maxAttempts: number;
  /** Path on DSH's web server for GitHub webhooks; empty disables the route. */
  webhookPath: string;
  /** Start paused (nothing read, no GitHub writes) on every start, until resumed from the panel or a tool. When false, a pause set from the panel survives restarts. */
  paused: boolean;
  /**
   * On start, carry on with the tasks that were running or queued when Tack
   * stopped (true), or leave them blocked until someone runs them again (false,
   * the default). Events that arrive meanwhile are handled either way.
   */
  resumeOnStart: boolean;
}

export interface GitHubSecrets {
  /** auth: token. A file holding the token (e.g. written by `gh auth token > file`). */
  tokenFile?: string;
  /** auth: app. The App id (not a secret). */
  appId?: string;
  /** auth: app. The App's private key (PEM file). */
  privateKeyFile?: string;
  /** The webhook secret, when the webhook route is on. */
  webhookSecretFile?: string;
}

export const DEFAULTS: Omit<BotConfig, "stateDir"> = {
  effort: "high",
  repos: [],
  trigger: "@mokoton",
  botLogin: "mokoton[bot]",
  auth: "app",
  github: {},
  githubApiUrl: "https://api.github.com",
  maxWorkers: 2,
  tickMs: 2_000,
  pollIntervalMs: 30_000,
  reconcileMs: 60_000,
  stallTimeoutMs: 600_000,
  maxRetryBackoffMs: 300_000,
  maxAttempts: 3,
  webhookPath: "/rein/github",
  paused: false,
  resumeOnStart: false,
};

function fail(message: string): never {
  throw new Error(`rein config: ${message}`);
}

function str(raw: Record<string, unknown>, key: string, fallback: string): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string") fail(`${key} must be a string`);
  return value;
}

function int(raw: Record<string, unknown>, key: string, fallback: number, min: number): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) fail(`${key} must be an integer >= ${min}`);
  return value;
}

/** `~/x` and absolute paths only: a relative path would depend on where Tack was started. */
function filePath(key: string, value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") fail(`github.${key} must be a path`);
  const path = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(path)) fail(`github.${key} must be an absolute path or start with ~/`);
  return path;
}

function githubSecrets(value: unknown): GitHubSecrets {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("github must be a map");
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((k) => !["tokenFile", "appId", "privateKeyFile", "webhookSecretFile"].includes(k));
  if (unknown.length > 0) fail(`github has unknown keys: ${unknown.join(", ")} (secrets go in files: tokenFile, privateKeyFile, webhookSecretFile)`);
  const appId = raw.appId;
  if (appId !== undefined && !(typeof appId === "string" && /^\d+$/.test(appId)) && !(typeof appId === "number" && Number.isInteger(appId) && appId > 0)) fail("github.appId must be a number");
  const tokenFile = filePath("tokenFile", raw.tokenFile);
  const privateKeyFile = filePath("privateKeyFile", raw.privateKeyFile);
  const webhookSecretFile = filePath("webhookSecretFile", raw.webhookSecretFile);
  return {
    ...(tokenFile !== undefined && { tokenFile }),
    ...(appId !== undefined && { appId: String(appId) }),
    ...(privateKeyFile !== undefined && { privateKeyFile }),
    ...(webhookSecretFile !== undefined && { webhookSecretFile }),
  };
}

function flag(raw: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = raw[key] ?? fallback;
  if (typeof value !== "boolean") fail(`${key} must be a boolean`);
  return value;
}

/** The bot's configuration; undefined while it is off. `misplaced` are settings at the top, where they stood before the bot was one entrance of two. */
export function parseConfig(input: unknown, stateDir: string): { bot?: BotConfig; misplaced: string[] } {
  const top = (input ?? {}) as Record<string, unknown>;
  if (typeof top !== "object" || Array.isArray(top)) fail("expected an object");
  // An empty list is what the package itself used to install.
  const misplaced = Object.keys(top).filter((key) => key !== "bot" && !(Array.isArray(top[key]) && (top[key] as unknown[]).length === 0));
  const raw = (top.bot ?? {}) as Record<string, unknown>;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("bot must be a map, with enabled: true to switch it on");
  if (!flag(raw, "enabled", false)) return { misplaced };
  const unknown = Object.keys(raw).filter((key) => !["enabled", "stateDir", ...Object.keys(DEFAULTS)].includes(key));
  if (unknown.length > 0) fail(`bot has unknown keys: ${unknown.join(", ")}`);
  const repos = raw.repos ?? [];
  if (!Array.isArray(repos) || repos.some((r) => typeof r !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(r))) fail("repos must be a list of owner/name");
  const auth = str(raw, "auth", DEFAULTS.auth);
  if (auth !== "app" && auth !== "token") fail("auth must be app or token");
  if (auth === "token" && !repos.length) fail("development token access requires an explicit repo allowlist");
  const trigger = str(raw, "trigger", DEFAULTS.trigger);
  if (trigger.trim() === "") fail("trigger must not be empty");
  const botLogin = str(raw, "botLogin", DEFAULTS.botLogin);
  if (!/^[a-z0-9-]+\[bot\]$/i.test(botLogin)) fail("botLogin must be the GitHub App login <slug>[bot]");
  const bot: BotConfig = {
    stateDir: str(raw, "stateDir", stateDir),
    effort: str(raw, "effort", DEFAULTS.effort),
    repos: repos as string[],
    trigger,
    botLogin,
    auth,
    github: githubSecrets(raw.github),
    githubApiUrl: str(raw, "githubApiUrl", DEFAULTS.githubApiUrl).replace(/\/+$/, ""),
    maxWorkers: int(raw, "maxWorkers", DEFAULTS.maxWorkers, 1),
    tickMs: int(raw, "tickMs", DEFAULTS.tickMs, 100),
    pollIntervalMs: int(raw, "pollIntervalMs", DEFAULTS.pollIntervalMs, 0),
    reconcileMs: int(raw, "reconcileMs", DEFAULTS.reconcileMs, 1_000),
    stallTimeoutMs: int(raw, "stallTimeoutMs", DEFAULTS.stallTimeoutMs, 1_000),
    maxRetryBackoffMs: int(raw, "maxRetryBackoffMs", DEFAULTS.maxRetryBackoffMs, 1_000),
    maxAttempts: int(raw, "maxAttempts", DEFAULTS.maxAttempts, 1),
    webhookPath: str(raw, "webhookPath", DEFAULTS.webhookPath),
    paused: flag(raw, "paused", DEFAULTS.paused),
    resumeOnStart: flag(raw, "resumeOnStart", DEFAULTS.resumeOnStart),
  };
  return { bot, misplaced };
}
