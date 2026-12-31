/**
 * @tack/rein. Rein itself reviews and answers questions, read-only: a subagent
 * of DSH (`ctx.subagents`, provider `rein`), declared in ../cordis.patch.yml
 * and called there by whoever needs a reader: Spur's review step, or a
 * conversation through `subagent_rein`. None of that is in this file.
 *
 * This plugin is the other entrance, the GitHub bot, off unless the
 * configuration switches it on. Its readers are that same subagent (./delegate.ts).
 *
 * Its checkouts and records follow DSH's workspaces (./lab.ts): they go to the
 * DSH workspace cloned from the repository, else to DSH's first workspace;
 * `stateDir` is used only when DSH has no workspace.
 *
 * It needs DSH's storage domain for durable state. Optional host seams are
 * picked up when present: `tools` (agent tools), `connection` (owner-only
 * management API), `webServer` (GitHub webhook route), `credentials` (GitHub
 * secrets not given as files in the config).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type BotConfig, parseConfig, type GitHubSecrets } from "./config.js";
import type { Read } from "./core/attempts.js";
import { Engine, type Log } from "./core/engine.js";
import type { Task } from "./core/model.js";
import { INITIAL_GLOBAL, type GlobalState, type Store } from "./core/store.js";
import { handle } from "./api/http.js";
import { reinTools, type ToolLike } from "./api/tools.js";
import { AppAuth, TokenAuth, type SecretName, type SecretResolver } from "./tracker/github/auth.js";
import { GitHubTracker } from "./tracker/github/tracker.js";
import { webhookHandler } from "./tracker/github/webhook.js";
import type { Trigger } from "./core/model.js";
import { Workspaces } from "./workspace/workspaces.js";
import { LabRecorder, repoHome, repoWorkspace, type Recorder } from "./lab.js";
import { recorders, SessionBinder, type Jobs } from "./sessions.js";
import { openSession, resolveTackHome, sessionExists } from "@tack/devkit";
import { delegate, type DelegateHost } from "./delegate.js";
import { z } from "zod";

export const name = "tack-rein";

/** Structural view of the DSH services this plugin touches; no runtime import of DSH. */
interface DomainLike {
  global: { get(): unknown; set(value: unknown): Promise<void> };
  table(name: string): Store["tasks"];
  close(): Promise<void>;
}
interface Services {
  storageDomain: { open(spec: unknown): Promise<DomainLike> };
  tools: { register(tool: ToolLike): () => void };
  connection: { fetch: { register(route: { path: string; methods: ("GET" | "POST")[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => unknown } };
  webServer: { register(route: { kind: "exact" | "prefix"; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }): () => void };
}
interface Ctx {
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown;
  inject<K extends keyof Services>(names: K[], callback: (ctx: Ctx & Pick<Services, K>) => unknown): unknown;
  get(name: string): unknown;
  on: DelegateHost["on"];
  logger?: { info(m: string): void; warn(m: string): void; error(m: string): void };
}

const STATE_VERSION = 1;

/** The storage-domain spec (what `defineDomain` would return; built here without importing DSH). */
export function domainSpec(): unknown {
  const loose = z.looseObject({});
  return {
    // Not "rein", which holds the tasks of the bot that wrote code.
    name: "rein_bot",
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
  token: "REIN_GITHUB_TOKEN",
  appId: "REIN_GITHUB_APP_ID",
  privateKey: "REIN_GITHUB_PRIVATE_KEY",
  webhookSecret: "REIN_GITHUB_WEBHOOK_SECRET",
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

function githubTracker(config: BotConfig, secrets: SecretResolver): GitHubTracker {
  return new GitHubTracker({
    apiUrl: config.githubApiUrl,
    auth: new AppAuth(config.githubApiUrl, secrets, config.botLogin),
    ...(config.auth === "token" && { readAuth: new TokenAuth(secrets) }),
    trigger: config.trigger,
  });
}

/**
 * Everything but the host wiring (kept apart so tests can build it without a
 * DSH host). `workspaceRoot` names the workspace a repository's checkouts go
 * to (undefined: `stateDir`, and no records).
 */
export function build(config: BotConfig, store: Store, secrets: SecretResolver, log: Log, read: Read, workspaceRoot?: (repo: string) => string | undefined, extra?: Recorder): Built {
  const tracker = githubTracker(config, secrets);
  const home = (repo: string): string => {
    const root = workspaceRoot?.(repo);
    return root !== undefined ? repoHome(root, repo) : join(config.stateDir, "work", repo.replace("/", "__"));
  };
  const recorder = recorders(workspaceRoot !== undefined ? new LabRecorder(workspaceRoot) : undefined, extra);
  const engine = new Engine({ config, store, tracker, workspaces: new Workspaces(home, tracker), read, ...(recorder !== undefined && { recorder }), log });
  return { engine, tracker, tools: reinTools(engine) };
}

export function apply(ctx: Ctx, rawConfig: unknown): void {
  const { bot, misplaced } = parseConfig(rawConfig, join(resolveTackHome(), "rein"));
  const log: Log = (level, message) => (ctx.logger ? ctx.logger[level](message) : console[level === "info" ? "log" : level](`[rein] ${message}`));
  if (misplaced.length > 0) log("warn", `rein: ${misplaced.join(", ")} ${misplaced.length === 1 ? "is a setting" : "are settings"} of the GitHub bot and must stand under \`bot:\`, next to \`enabled: true\`; ${bot === undefined ? "the bot is off" : "ignored"}`);
  if (bot !== undefined) ctx.inject(["storageDomain"], (inner) => inner.effect(() => start(inner, bot, log), "rein: GitHub bot"));
}

/** Starts the bot; the answer stops it. */
async function start(ctx: Ctx & Pick<Services, "storageDomain">, config: BotConfig, log: Log): Promise<() => Promise<void>> {
  const get = (service: string) => ctx.get(service);
  const secrets = secretResolver(config.github, get);
  const store = domainStore(await ctx.storageDomain.open(domainSpec()));
  // DSH's registered workspaces, read at each use: one added later is picked up.
  const dshWorkspaces = (): string[] => {
    const registry = ctx.get("workspaceRegistry") as { list(): { path: string }[] } | undefined;
    try {
      return registry?.list().map((workspace) => workspace.path) ?? [];
    } catch {
      return [];
    }
  };
  /** The latest checkout of a repository that is still on disk. */
  const heldBy = (repo: string): string | undefined => {
    let latest: Task | undefined;
    for (const [, task] of store.tasks.entries())
      if (task.repo === repo && task.workspace !== undefined && task.updatedAt >= (latest?.updatedAt ?? 0) && existsSync(task.workspace)) latest = task;
    return latest?.workspace;
  };
  const workspaceOf = (repo: string) => repoWorkspace(repo, dshWorkspaces(), heldBy(repo));
  let cancelTask: (key: string) => void = () => {};
  // A request from GitHub comes from no session, so every task gets one (./sessions.ts); its readers are children of it.
  const binder = new SessionBinder({
    path: join(config.stateDir, "sessions.json"),
    jobs: () => ctx.get("jobs") as Jobs | undefined,
    exists: (sessionId) => sessionExists(get, sessionId),
    open: async (task) => {
      if (ctx.get("sessionController") === undefined) return undefined;
      const { sessionId } = await openSession(get, workspaceOf(task.repo) ?? config.stateDir, `Rein: ${task.repo}#${task.number} ${task.title}`.slice(0, 120));
      return sessionId;
    },
    cancel: (key) => cancelTask(key),
    warn: (message) => log("warn", message),
  });
  const ask = delegate(ctx);
  const read: Read = async (task, spec) => {
    const session = await binder.ensure(task);
    if (session === undefined) throw new Error("the bot needs `tack web`: this Tack opens no sessions");
    return ask(session, spec);
  };
  const { engine, tools } = build(config, store, secrets, log, read, workspaceOf, binder);
  cancelTask = (key) => void engine.cancel(key).catch((error: unknown) => log("warn", `${key}: cancel failed: ${String(error)}`));
  await engine.start();
  const timer = setInterval(() => void engine.tick(), config.tickMs);
  void engine.tick();

  ctx.inject(["tools"], (c) => {
    for (const tool of tools) c.effect(() => c.tools.register(tool), `rein: tool ${tool.name}`);
  });
  ctx.inject(["connection"], (c) => {
    c.effect(() => c.connection.fetch.register({ path: "/api/rein", methods: ["GET", "POST"], requestBody: "buffered", fetch: (request) => handle(engine, request, (key) => binder.sessionOf(key), workspaceOf) }), "rein: management API");
  });
  if (config.webhookPath !== "") {
    ctx.inject(["webServer"], (c) => {
      const handler = webhookHandler({
        secret: () => secrets("webhookSecret"),
        options: () => ({ trigger: config.trigger, botLogin: config.botLogin, repos: engine.repos() }),
        intake: (triggers: Trigger[]) => void engine.intake(triggers).then(() => engine.tick()).catch((error: unknown) => log("error", `webhook intake: ${String(error)}`)),
        log: (m) => log("warn", m),
      });
      c.effect(() => c.webServer.register({ kind: "exact", path: config.webhookPath, handler }), "rein: GitHub webhook");
    });
  }
  log("info", `rein: the GitHub bot serves ${config.repos.join(", ") || "every repository the App is installed on"} as ${config.botLogin}, ${config.maxWorkers} at a time`);
  return async () => {
    clearInterval(timer);
    await engine.stop();
    await store.close();
  };
}
