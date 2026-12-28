/**
 * Plugin configuration (the `tack-superagent` row's `config` in a profile
 * patch). Parsed by hand so the package needs no host schema library.
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Driver } from "./core/model.js";

export interface SuperagentConfig {
  /** Mirrors and checkouts when DSH has no workspace (default `$TACK_HOME/superagent`); otherwise they follow DSH's workspaces. */
  stateDir: string;
  /**
   * Repositories the bot serves, as owner/name. Empty (the default) with an
   * App: every repository the App is installed on. What it watches in each is
   * the repository's own WORKFLOW.md (`watch:`).
   */
  repos: string[];
  /** A comment that contains this word addresses the bot. */
  trigger: string;
  /** Adding this label to an issue starts a task; empty disables. */
  label: string;
  /** Work branches are `<branchPrefix>/<number>-<slug>`. */
  branchPrefix: string;
  /** Expected GitHub App login, checked against the installation and write receipts. */
  botLogin: string;
  /** A fixed token is only for development reads and Git. API writes require the App. */
  auth: "app" | "token";
  /**
   * Where the GitHub secrets come from: a file named here (read on every use,
   * so it can be rotated in place), else Tack's credential store
   * (`tack auth set SUPERAGENT_GITHUB_…`).
   */
  github: GitHubSecrets;
  githubApiUrl: string;
  defaultDriver: Driver;
  maxWorkers: number;
  /** Scheduler pass interval. */
  tickMs: number;
  /** Polling interval; 0 disables polling: the webhook alone reports, and nothing under a repository's `watch:` does. */
  pollIntervalMs: number;
  /** Reconcile interval for running and waiting tasks against GitHub. */
  reconcileMs: number;
  /** A worker silent for this long is interrupted and retried. */
  stallTimeoutMs: number;
  maxRetryBackoffMs: number;
  /** Consecutive failed attempts before a task is blocked for a person. */
  maxAttempts: number;
  /** Turns per attempt, unless the repository's WORKFLOW.md says otherwise. */
  maxTurns: number;
  /** Path on DSH's web server for GitHub webhooks; empty disables the route. */
  webhookPath: string;
  codexCommand: string[];
  /**
   * Codex sandbox when a repository's WORKFLOW.md does not set one. Use
   * danger-full-access only where Codex's sandbox cannot start (bubblewrap
   * refused in a container) and the host itself is the boundary.
   */
  codexSandbox: "workspace-write" | "read-only" | "danger-full-access";
  /** argv prefix for Claude Code's CLI. */
  claudeCommand: string[];
  /** Start paused (no dispatch, no GitHub writes) on every start, until resumed from the panel or a tool. When false, a pause set from the panel survives restarts. */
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

export const DEFAULTS: Omit<SuperagentConfig, "stateDir"> = {
  repos: [],
  trigger: "@tack-bot",
  label: "tack",
  botLogin: "tack-bot[bot]",
  branchPrefix: "tack",
  auth: "app",
  github: {},
  githubApiUrl: "https://api.github.com",
  defaultDriver: "codex",
  maxWorkers: 2,
  tickMs: 2_000,
  pollIntervalMs: 30_000,
  reconcileMs: 60_000,
  stallTimeoutMs: 600_000,
  maxRetryBackoffMs: 300_000,
  maxAttempts: 3,
  maxTurns: 8,
  webhookPath: "/superagent/github",
  codexCommand: ["codex", "app-server"],
  codexSandbox: "workspace-write",
  claudeCommand: ["claude"],
  paused: false,
  resumeOnStart: false,
};

function fail(message: string): never {
  throw new Error(`superagent config: ${message}`);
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

function argv(raw: Record<string, unknown>, key: string, fallback: string[]): string[] {
  const value = raw[key] ?? fallback;
  if (!Array.isArray(value) || value.length === 0 || value.some((p) => typeof p !== "string")) fail(`${key} must be a non-empty argv list`);
  return value as string[];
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

export function parseConfig(input: unknown): SuperagentConfig {
  const raw = (input ?? {}) as Record<string, unknown>;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("expected an object");
  const stateDir = raw.stateDir;
  if (typeof stateDir !== "string" || stateDir === "") fail("stateDir is required");
  const repos = raw.repos ?? [];
  if (!Array.isArray(repos) || repos.some((r) => typeof r !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(r))) fail("repos must be a list of owner/name");
  const auth = str(raw, "auth", DEFAULTS.auth);
  if (auth !== "app" && auth !== "token") fail("auth must be app or token");
  if (auth === "token" && !repos.length) fail("development token access requires an explicit repo allowlist");
  const driver = str(raw, "defaultDriver", DEFAULTS.defaultDriver);
  if (driver !== "codex" && driver !== "claude") fail("defaultDriver must be codex or claude");
  const codexCommand = argv(raw, "codexCommand", DEFAULTS.codexCommand);
  const codexSandbox = str(raw, "codexSandbox", DEFAULTS.codexSandbox);
  if (codexSandbox !== "workspace-write" && codexSandbox !== "read-only" && codexSandbox !== "danger-full-access") fail("codexSandbox must be workspace-write, read-only or danger-full-access");
  const paused = raw.paused ?? DEFAULTS.paused;
  if (typeof paused !== "boolean") fail("paused must be a boolean");
  const resumeOnStart = raw.resumeOnStart ?? DEFAULTS.resumeOnStart;
  if (typeof resumeOnStart !== "boolean") fail("resumeOnStart must be a boolean");
  const trigger = str(raw, "trigger", DEFAULTS.trigger);
  if (trigger.trim() === "") fail("trigger must not be empty");
  const botLogin = str(raw, "botLogin", DEFAULTS.botLogin);
  if (!/^[a-z0-9-]+\[bot\]$/i.test(botLogin)) fail("botLogin must be the GitHub App login <slug>[bot]");
  return {
    stateDir,
    repos: repos as string[],
    trigger,
    label: str(raw, "label", DEFAULTS.label),
    branchPrefix: str(raw, "branchPrefix", DEFAULTS.branchPrefix).replace(/^\/+|\/+$/g, "") || DEFAULTS.branchPrefix,
    botLogin,
    auth,
    github: githubSecrets(raw.github),
    githubApiUrl: str(raw, "githubApiUrl", DEFAULTS.githubApiUrl).replace(/\/+$/, ""),
    defaultDriver: driver,
    maxWorkers: int(raw, "maxWorkers", DEFAULTS.maxWorkers, 1),
    tickMs: int(raw, "tickMs", DEFAULTS.tickMs, 100),
    pollIntervalMs: int(raw, "pollIntervalMs", DEFAULTS.pollIntervalMs, 0),
    reconcileMs: int(raw, "reconcileMs", DEFAULTS.reconcileMs, 1_000),
    stallTimeoutMs: int(raw, "stallTimeoutMs", DEFAULTS.stallTimeoutMs, 1_000),
    maxRetryBackoffMs: int(raw, "maxRetryBackoffMs", DEFAULTS.maxRetryBackoffMs, 1_000),
    maxAttempts: int(raw, "maxAttempts", DEFAULTS.maxAttempts, 1),
    maxTurns: int(raw, "maxTurns", DEFAULTS.maxTurns, 1),
    webhookPath: str(raw, "webhookPath", DEFAULTS.webhookPath),
    codexCommand,
    codexSandbox,
    claudeCommand: argv(raw, "claudeCommand", DEFAULTS.claudeCommand),
    paused,
    resumeOnStart,
  };
}
