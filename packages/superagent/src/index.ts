/**
 * @tack/superagent: the DSH plugin entry. Written against DSH seams only
 * (structural types for the host; the `@tack/*` imports are plain libraries:
 * `@tack/lab` for molab's workspace format, and `@tack/devkit`, shared with
 * @tack/autodev, for the `tack superagent` command), so the same package can later
 * be mounted by another DSH host such as WiSE Runtime.
 *
 * Work and records follow DSH's workspaces (./lab.ts): a repository's
 * mirror, task checkouts and run records go to the DSH workspace cloned from
 * it, else to DSH's first workspace; `stateDir` is used only when DSH has no
 * workspace.
 *
 * Requires DSH's storage domain for durable state. Optional host seams are
 * picked up when present: `tools` (agent tools), `connection` (owner-only
 * management API), `webServer` (GitHub webhook route), `credentials` (GitHub
 * secrets not given as files in the config). Runs only in a long-lived profile
 * (`web`); a one-shot headless run would never reach its first tick.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseConfig, type GitHubSecrets, type SuperagentConfig } from "./config.js";
import { Engine, type Log } from "./core/engine.js";
import type { Effect, Task } from "./core/model.js";
import { FileStore, INITIAL_GLOBAL, type GlobalState, type Store } from "./core/store.js";
import { handle } from "./api/http.js";
import { superagentTools, type ToolLike } from "./api/tools.js";
import { AppAuth, TokenAuth, type SecretName, type SecretResolver } from "./tracker/github/auth.js";
import { GitHubTracker } from "./tracker/github/tracker.js";
import { webhookHandler } from "./tracker/github/webhook.js";
import type { Trigger } from "./core/model.js";
import { Workspaces } from "./workspace/workspaces.js";
import { LabRecorder, repoHome, repoWorkspace, type Recorder } from "./lab.js";
import { recorders, SessionBinder, type Jobs } from "./sessions.js";
import { openSession, REVIEW_SERVICE, type Reviewer } from "@tack/devkit";
import { ReviewOnly } from "./core/review-only.js";
import { CodexDriver } from "./worker/codex.js";
import { ClaudeDriver } from "./worker/claude.js";
import { z } from "zod";

export const name = "tack-superagent";
export const inject = ["storageDomain"];

/** Structural view of the DSH services this plugin touches; no runtime import of DSH. */
interface DomainLike {
  global: { get(): unknown; set(value: unknown): Promise<void> };
  table(name: string): Store["tasks"];
  close(): Promise<void>;
}
interface Services {
  tools: { register(tool: ToolLike): () => void };
  connection: { fetch: { register(route: { path: string; methods: ("GET" | "POST")[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => unknown } };
  webServer: { register(route: { kind: "exact" | "prefix"; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }): () => void };
}
interface Ctx {
  provide?(name: string, service: Reviewer): unknown;
  storageDomain: { open(spec: unknown): Promise<DomainLike> };
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown;
  inject<K extends keyof Services>(names: K[], callback: (ctx: Ctx & Pick<Services, K>) => void): unknown;
  get(name: string): unknown;
  logger?: { info(m: string): void; warn(m: string): void; error(m: string): void };
}

const STATE_VERSION = 1;

/** The storage-domain spec (what `defineDomain` would return; built here without importing DSH). */
export function domainSpec(): unknown {
  const loose = z.looseObject({});
  return {
    name: "superagent",
    version: STATE_VERSION,
    layout: "single",
    invalidRecords: "backup-and-skip",
    global: { schema: z.looseObject({ paused: z.boolean(), cursors: z.record(z.string(), z.string()), effectSeq: z.number() }), initial: INITIAL_GLOBAL },
    tables: { tasks: { valueSchema: loose }, triggers: { valueSchema: z.number() }, effects: { valueSchema: loose } },
  };
}

export function domainStore(domain: DomainLike): Store {
  return {
    tasks: domain.table("tasks") as Store["tasks"],
    triggers: domain.table("triggers") as unknown as Store["triggers"],
    effects: domain.table("effects") as unknown as Store["effects"],
    global: { get: () => ({ ...INITIAL_GLOBAL, ...(domain.global.get() as GlobalState) }), set: (value) => domain.global.set(value) },
    close: () => domain.close(),
  };
}

/** The credential-store names, for `tack auth set` (declared in package.json `dsh.bundle.credentials`). */
export const CREDENTIAL_NAMES: Record<SecretName, string> = {
  token: "SUPERAGENT_GITHUB_TOKEN",
  appId: "SUPERAGENT_GITHUB_APP_ID",
  privateKey: "SUPERAGENT_GITHUB_PRIVATE_KEY",
  webhookSecret: "SUPERAGENT_GITHUB_WEBHOOK_SECRET",
};

function readSecretFile(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch (error) {
    throw new Error(`cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`, { cause: error });
  }
  if (text === "") throw new Error(`${path} is empty`);
  return text;
}

/**
 * Secrets from the files the config names, read on every use (rotate in
 * place), else from the host's credential store. Never from this process's
 * environment: the deployment's config file is the one place to look.
 */
export function secretResolver(secrets: GitHubSecrets, get: (name: string) => unknown): SecretResolver {
  const files: Partial<Record<SecretName, string>> = { token: secrets.tokenFile, privateKey: secrets.privateKeyFile, webhookSecret: secrets.webhookSecretFile };
  return async (secret) => {
    if (secret === "appId" && secrets.appId !== undefined) return secrets.appId;
    const file = files[secret];
    if (file !== undefined) return readSecretFile(file);
    const credentials = get("credentials") as { resolve(ref: string): Promise<{ value: string } | undefined> } | undefined;
    if (credentials === undefined) return undefined;
    try {
      return (await credentials.resolve(CREDENTIAL_NAMES[secret]))?.value || undefined;
    } catch {
      return undefined; // not in the store
    }
  };
}

export interface Built {
  engine: Engine;
  tracker: GitHubTracker;
  tools: ToolLike[];
}

/**
 * Everything but the host wiring (kept apart so tests can build it without a
 * DSH host). `workspaceRoot` names the workspace a repository's work goes to
 * (undefined: `stateDir`, and no records).
 */
export function build(config: SuperagentConfig, store: Store, secrets: SecretResolver, log: Log, workspaceRoot?: (repo: string) => string | undefined, extra?: Recorder): Built {
  const auth = config.auth === "app" ? new AppAuth(config.githubApiUrl, secrets) : new TokenAuth(secrets);
  const tracker = new GitHubTracker({ apiUrl: config.githubApiUrl, auth, trigger: config.trigger, label: config.label, botLogin: config.botLogin, branchPrefix: config.branchPrefix });
  const home = (repo: string): string => {
    const root = workspaceRoot?.(repo);
    return root !== undefined ? repoHome(root, repo) : join(config.stateDir, "work", repo.replace("/", "__"));
  };
  const workspaces = new Workspaces(home, tracker);
  const engine = new Engine({
    config,
    store,
    tracker,
    workspaces,
    drivers: { codex: new CodexDriver(config.codexCommand), claude: new ClaudeDriver({ command: config.claudeCommand }) },
    ...((): { recorder?: Recorder } => {
      const recorder = recorders(workspaceRoot !== undefined ? new LabRecorder(workspaceRoot) : undefined, extra);
      return recorder !== undefined ? { recorder } : {};
    })(),
    log,
  });
  return { engine, tracker, tools: superagentTools(engine) };
}

export async function apply(ctx: Ctx, rawConfig: unknown): Promise<void> {
  const home = process.env.TACK_HOME?.trim() || join(homedir(), ".tack");
  const config = parseConfig({ stateDir: join(home, "superagent"), ...(rawConfig as object) });
  const logger = ctx.logger;
  const log: Log = (level, message) => (logger ? logger[level](message) : console[level === "info" ? "log" : level](`[superagent] ${message}`));
  const reviewOnly = (rawConfig as { reviewOnly?: unknown } | null)?.reviewOnly;
  if (reviewOnly !== undefined && typeof reviewOnly !== "boolean") throw new Error("reviewOnly must be a boolean");
  if (reviewOnly) {
    if (!config.repos.length || !ctx.provide)
      throw new Error("Review-only mode requires an explicit repo allowlist and a Cordis service host");
    const secrets = secretResolver(config.github, (n) => ctx.get(n));
    const auth = config.auth === "app" ? new AppAuth(config.githubApiUrl, secrets) : new TokenAuth(secrets);
    const tracker = new GitHubTracker({
      apiUrl: config.githubApiUrl,
      auth,
      trigger: config.trigger,
      label: config.label,
      botLogin: config.botLogin,
      branchPrefix: config.branchPrefix,
    });
    ctx.provide(
      REVIEW_SERVICE,
      new ReviewOnly(config.repos, config.stateDir, tracker, new CodexDriver(config.codexCommand)),
    );
    return;
  }
  const domain = await ctx.storageDomain.open(domainSpec());
  const store = domainStore(domain);
  const secrets = secretResolver(config.github, (n) => ctx.get(n));
  // DSH's registered workspaces, read at each use: one added later is picked up.
  const dshWorkspaces = (): string[] => {
    const registry = ctx.get("workspaceRegistry") as { list(): { path: string }[] } | undefined;
    try {
      return registry?.list().map((workspace) => workspace.path) ?? [];
    } catch {
      return [];
    }
  };
  const workspaceOf = (repo: string) => repoWorkspace(repo, dshWorkspaces());
  // Every task belongs to a DSH session (./sessions.ts); opened only where tack web can open sessions.
  let cancelTask: (key: string) => void = () => {};
  const binder = new SessionBinder({
    path: join(config.stateDir, "sessions.json"),
    jobs: () => ctx.get("jobs") as Jobs | undefined,
    exists: async (sessionId) => {
      const controller = ctx.get("sessionController") as { resolveAgent(id: string): Promise<{ agent: unknown } | { error: unknown }> } | undefined;
      const found = await controller?.resolveAgent(sessionId).catch(() => undefined);
      return found !== undefined && "agent" in found;
    },
    open: async (task) => {
      if (ctx.get("sessionController") === undefined) return undefined;
      const { sessionId } = await openSession((name) => ctx.get(name), workspaceOf(task.repo) ?? config.stateDir, `Superagent: ${task.repo}#${task.number} ${task.title}`.slice(0, 120));
      return sessionId;
    },
    cancel: (key) => cancelTask(key),
    warn: (message) => log("warn", message),
  });
  const { engine, tools } = build(config, store, secrets, log, workspaceOf, binder);
  cancelTask = (key) => void engine.cancel(key).catch((error: unknown) => log("warn", `${key}: cancel failed: ${String(error)}`));
  await engine.start();

  ctx.effect(() => {
    const timer = setInterval(() => void engine.tick(), config.tickMs);
    void engine.tick();
    return async () => {
      clearInterval(timer);
      await engine.stop();
      await store.close();
    };
  }, "superagent: scheduler");

  ctx.inject(["tools"], (c) => {
    for (const tool of tools) c.effect(() => c.tools.register(tool), `superagent: tool ${tool.name}`);
  });

  ctx.inject(["connection"], (c) => {
    c.effect(() => c.connection.fetch.register({ path: "/api/superagent", methods: ["GET", "POST"], requestBody: "buffered", fetch: (request) => handle(engine, request, (key) => binder.sessionOf(key), workspaceOf) }), "superagent: management API");
  });

  if (config.webhookPath !== "") {
    ctx.inject(["webServer"], (c) => {
      const handler = webhookHandler({
        secret: () => secrets("webhookSecret"),
        options: () => ({ trigger: config.trigger, label: config.label, botLogin: config.botLogin, repos: engine.repos() }),
        intake: (triggers: Trigger[]) => void engine.intake(triggers).then(() => engine.tick()).catch((error: unknown) => log("error", `webhook intake: ${String(error)}`)),
        log: (m) => log("warn", m),
      });
      c.effect(() => c.webServer.register({ kind: "exact", path: config.webhookPath, handler }), "superagent: GitHub webhook");
    });
  }
  log("info", `superagent: serving ${config.repos.join(", ") || (config.auth === "app" ? "every repository the App is installed on" : "(no repositories)")} with ${config.maxWorkers} worker slot(s); work and records in the matching DSH workspace`);
}

export { Engine, FileStore, parseConfig };
export type { Effect, SuperagentConfig, Task };
