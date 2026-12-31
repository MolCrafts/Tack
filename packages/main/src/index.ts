/**
 * `tack-main`: the session's agent runs on Codex or Claude Code instead of
 * DSH's model router. Registers the LLM routes `codex` and `claude-code`
 * (./adapter.ts); a model selection `codex/<model>` or `claude-code/<model>`
 * (`default` = the engine's own default) picks the engine and model, so the
 * profile default (`tack model use`) and the session's model picker both work.
 */
import { join } from "node:path";
import { checkCodex } from "@tack/codex/check";
import { codexBinary } from "@tack/codex/binary";
import { probeSandbox, unsandboxed } from "@tack/codex/sandbox";
import { resolveTackHome } from "@tack/devkit";
import { ClaudeCodeHarness, CodexHarness, type Permissions } from "@tack/harness";
import { MainAdapter } from "./adapter.js";
import { HarnessSessions, type Engine } from "./sessions.js";
import { defaultLevel, levelOfMode, narrower } from "./sandbox.js";
import { dshTools, type ToolRuntime } from "./tools.js";

export { MainAdapter, activityLine, runTurn, DEFAULT_MODEL } from "./adapter.js";
export { pendingInput, transcript } from "./conversation.js";
export { HarnessSessions, type Engine } from "./sessions.js";
export { dshTools, NATIVE_OWNED, resultText } from "./tools.js";

export const name = "tack-main";
export const inject = ["llm", "tools", "agents"];

export interface Config {
  /** Where session bindings live; default `$TACK_HOME/tack-main`. A profile that sets `permissions` replaces the whole row config. */
  stateDir?: string;
  /**
   * The most the engines' own tools may do: workspace-write, full, read-only. A
   * session whose DSH sandbox mode is narrower runs at that. Default: full where
   * Codex's own config.toml says `danger-full-access` (or DSH_PERMISSION_MODE
   * does); else workspace-write, or full, with a warning, on a machine that
   * refuses Codex's sandbox (a container without user namespaces).
   */
  permissions?: Permissions;
  /** Claude Code CLI; default `claude` on PATH. Codex is the package-local release. */
  claudeBinary?: string;
}

/** Claude Code has no model listing; these are the current family ids. */
export const CLAUDE_MODELS = [
  { id: "claude-fable-5-2", name: "Claude Fable 5.2" },
  { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
];

interface Ctx {
  llm: { registerAdapter(providers: string[], adapter: MainAdapter): () => void };
  tools: ToolRuntime;
  agents: { get(id: string): { session: unknown } | undefined };
  get(name: string): unknown;
  logger?(name: string): { warn(message: string): void };
  effect?(execute: () => () => void | Promise<void>): void;
  on?(event: "agent/disposed", listener: (event: { agent: { session: { id: unknown } } }) => void): void;
  on?(event: "dispose", listener: () => void): void;
}

function sessionCwd(ctx: Ctx, id: string): string {
  const agent = ctx.agents.get(id);
  if (agent === undefined) return process.cwd();
  const service = ctx.get("workingDirectory") as { get(session: unknown): string } | undefined;
  try {
    if (service !== undefined) return service.get(agent.session);
  } catch {
    // fall through to the header
  }
  const cwd = (agent.session as { header?: { cwd?: unknown } }).header?.cwd;
  return typeof cwd === "string" ? cwd : process.cwd();
}

/** The level the DSH session's own sandbox mode allows, where the composition has one: its permission preset, a delegation's mode, the deployment's default. */
function sessionLevel(ctx: Ctx, id: string | undefined): Permissions {
  const policy = ctx.get("sandboxPolicy") as { resolve(request: { session?: unknown }): { mode: string } } | undefined;
  if (policy === undefined) return "full";
  const session = id === undefined ? undefined : ctx.agents.get(id)?.session;
  return levelOfMode(policy.resolve(session === undefined ? {} : { session }).mode);
}

export function apply(ctx: Ctx, config: Config = {}): void {
  const warn = (message: string): void => {
    const logger = ctx.logger?.("tack-main");
    if (logger !== undefined) logger.warn(message);
    else process.stderr.write(`${message}\n`);
  };
  let bound: Promise<Permissions> | undefined;
  const rowLevel = (): Promise<Permissions> => (bound ??= config.permissions !== undefined || unsandboxed() ? Promise.resolve(config.permissions ?? "full") : probeSandbox(codexBinary()).then((probe) => defaultLevel(probe, warn)));
  const sessions = new HarnessSessions({
    stateDir: config.stateDir ?? join(resolveTackHome(), "tack-main"),
    harnesses: {
      codex: new CodexHarness({ binary: codexBinary(), clientVersion: "tack" }),
      "claude-code": new ClaudeCodeHarness(config.claudeBinary !== undefined ? { binary: config.claudeBinary } : {}),
    },
    permissions: async (id) => narrower(await rowLevel(), sessionLevel(ctx, id)),
    cwd: (id) => sessionCwd(ctx, id),
    tools: (id) => dshTools(ctx.tools, ctx.agents.get(id)),
    warn,
  });
  // Without this every finished in-process subagent would keep its engine process until Tack exits.
  ctx.on?.("agent/disposed", ({ agent }) => {
    const id = String(agent.session.id);
    sessions.end(id).catch((error: unknown) => warn(`tack-main: could not stop the engine of ${id}: ${error instanceof Error ? error.message : String(error)}`));
  });
  let codexModels: { at: number; models: Promise<{ id: string }[]> } | undefined;
  const adapter = new MainAdapter({
    sessions,
    models: (engine: Engine) => {
      if (engine === "claude-code") return Promise.resolve(CLAUDE_MODELS);
      if (codexModels === undefined || Date.now() - codexModels.at > 10 * 60_000) {
        const models = checkCodex({ listOnly: true, timeoutMs: 30_000 }).then((check) => {
          if (check.error !== undefined) {
            codexModels = undefined; // asked again next time
            warn(`tack-main: could not list Codex's models: ${check.error}`);
          }
          return check.offered.map((model) => ({ id: model.id }));
        });
        codexModels = { at: Date.now(), models };
      }
      return codexModels.models;
    },
  });
  const unregister = ctx.llm.registerAdapter(["codex", "claude-code"], adapter);
  const stop = async (): Promise<void> => {
    unregister();
    await sessions.close();
  };
  if (ctx.effect !== undefined) ctx.effect(() => stop);
  else ctx.on?.("dispose", () => void stop());
}
