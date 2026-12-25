/**
 * `tack-main`: the session's agent runs on Codex or Claude Code instead of
 * DSH's model router. Registers the LLM routes `codex` and `claude-code`
 * (./adapter.ts); a model selection `codex/<model>` or `claude-code/<model>`
 * (`default` = the engine's own default) picks the engine and model, so the
 * profile default (`tack model use`) and the session's model picker both work.
 */
import { execFile } from "node:child_process";
import { checkCodex } from "@tack/codex/check";
import { codexBinary } from "@tack/codex/binary";
import { ClaudeCodeHarness, CodexHarness, type Permissions } from "@tack/harness";
import { MainAdapter } from "./adapter.js";
import { HarnessSessions, type Engine } from "./sessions.js";
import { dshTools, type ToolRuntime } from "./tools.js";

export { MainAdapter, pendingInput, transcript, activityLine, runTurn, DEFAULT_MODEL } from "./adapter.js";
export { HarnessSessions, type Engine } from "./sessions.js";
export { dshTools, NATIVE_OWNED, resultText } from "./tools.js";

export const name = "tack-main";
export const inject = ["llm", "tools", "agents"];

export interface Config {
  /** Where session bindings and native records live. */
  stateDir: string;
  /**
   * The engines' sandbox: workspace-write, full, read-only. Default: workspace-write
   * when Codex's sandbox can start on this machine, else full (a container without
   * user namespaces), with a warning.
   */
  permissions?: Permissions;
  /** Claude Code CLI; default `claude` on PATH. Codex is the package-local release. */
  claudeBinary?: string;
}

/** Claude Code has no model listing; these are the current family ids. */
export const CLAUDE_MODELS = [
  { id: "claude-fable-5-2", name: "Claude Fable 5.2" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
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

/** Whether Codex's OS sandbox starts here (Linux bubblewrap / macOS Seatbelt). */
export function sandboxWorks(binary: string): Promise<boolean> {
  const platform = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : undefined;
  if (platform === undefined) return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile(process.execPath, [binary, "sandbox", platform, "--full-auto", "--", "true"], { timeout: 20_000 }, (error) => resolve(error === null));
  });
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

export function apply(ctx: Ctx, config: Config): void {
  const warn = (message: string): void => {
    const logger = ctx.logger?.("tack-main");
    if (logger !== undefined) logger.warn(message);
    else process.stderr.write(`${message}\n`);
  };
  let permissions: Promise<Permissions> | undefined;
  const sessions = new HarnessSessions({
    stateDir: config.stateDir,
    harnesses: {
      codex: new CodexHarness({ binary: codexBinary(), clientVersion: "tack" }),
      "claude-code": new ClaudeCodeHarness(config.claudeBinary !== undefined ? { binary: config.claudeBinary } : {}),
    },
    permissions: () =>
      (permissions ??= config.permissions !== undefined
        ? Promise.resolve(config.permissions)
        : sandboxWorks(codexBinary()).then((works) => {
            if (!works) warn("tack-main: Codex's sandbox cannot start on this machine; the main agent runs without one (set `permissions` on the tack-main row to choose)");
            return works ? "workspace-write" : "full";
          })),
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
        codexModels = { at: Date.now(), models: checkCodex({ listOnly: true, timeoutMs: 30_000 }).then((check) => check.offered.map((model) => ({ id: model.id }))) };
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
