/**
 * The Codex harness: a persisted Codex thread over the official
 * `codex app-server` protocol (`./app-server.ts`), with the plugins' tools
 * mounted as the MCP server `tack`, and a headless `codex exec` description for
 * compute jobs.
 */
import { BRIDGE_SERVER_NAME } from "../bridge.js";
import { codexHome, copyCodexRollouts, writeSessionInfo } from "../record.js";
import { CODEX_TOKEN_ENV, codexAccountEnv, codexProviderArgs } from "../account.js";
import type { Harness, HarnessEvent, HeadlessLaunch, HeadlessSpec, Permissions, Session, SessionSpec, SessionStatus, Turn } from "../types.js";
import { shellLine } from "../shell.js";
import { AppServerProcess, turnErrorCode, type ThreadItem, type ThreadStartParams, type TurnOutcome, type TurnStartParams } from "./app-server.js";
import type { SandboxMode } from "./protocol/v2/SandboxMode.js";

export interface CodexHarnessOptions {
  /** The Codex CLI to run; default `codex` on `PATH`. */
  binary?: string;
  /** Client version reported in `initialize`. */
  clientVersion?: string;
}

const SANDBOX: Record<Permissions, SandboxMode> = {
  full: "danger-full-access",
  "workspace-write": "workspace-write",
  "read-only": "read-only",
};

/** Roles become part of the developer instructions; Codex spawns them with its own `spawn_agent`. */
export function codexInstructions(spec: SessionSpec): string {
  const roles = spec.roles ?? [];
  if (roles.length === 0) return spec.instructions;
  const lines = roles.map((role) => `### ${role.name}\n${role.description}\n\nInstructions to give it when you spawn it:\n${role.instructions}`);
  return `${spec.instructions}\n\n## Subagent roles\nSpawn these with spawn_agent when the work calls for them.\n\n${lines.join("\n\n")}`;
}

/** How long Codex waits for one bridge tool call: seven days, the longest a Tack run is expected to take. */
export const BRIDGE_TOOL_TIMEOUT_SEC = 7 * 24 * 3600;

export function threadSettings(spec: SessionSpec): Pick<ThreadStartParams, "cwd" | "model" | "approvalPolicy" | "sandbox" | "developerInstructions" | "config"> {
  return {
    cwd: spec.cwd,
    ...(spec.model !== undefined && { model: spec.model }),
    approvalPolicy: "never",
    sandbox: SANDBOX[spec.permissions],
    developerInstructions: codexInstructions(spec),
    // The bridge's tools run under the host's own policy; Codex's `never` would otherwise refuse every call.
    // They include foreground workflows and subagents that run for hours: Codex's default MCP call timeout
    // (300 s) cancelled autodev's first agent mid-run, so the bridge gets BRIDGE_TOOL_TIMEOUT_SEC instead.
    ...(spec.toolsUrl !== undefined && {
      config: { mcp_servers: { [BRIDGE_SERVER_NAME]: { url: spec.toolsUrl, default_tools_approval_mode: "approve", tool_timeout_sec: BRIDGE_TOOL_TIMEOUT_SEC } } },
    }),
  };
}

function turnOf(outcome: TurnOutcome): Turn {
  const answer = outcome.answer ?? outcome.lastMessage;
  const { error, turnUsage } = outcome;
  const code = error === undefined ? undefined : turnErrorCode(error);
  return {
    status: outcome.status === "completed" || outcome.status === "interrupted" ? outcome.status : "failed",
    ...(answer !== undefined && { answer }),
    ...(error !== undefined && { error: error.message }),
    ...(code !== undefined && { errorCode: code }),
    ...(turnUsage !== undefined && { usage: { inputTokens: turnUsage.inputTokens, cachedInputTokens: turnUsage.cachedInputTokens, outputTokens: turnUsage.outputTokens } }),
  };
}

class CodexSession implements Session {
  readonly harness = "codex";
  id = "";
  private state: SessionStatus = "starting";
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  /** This thread and every thread it spawned, for the record. */
  private readonly threads = new Set<string>();
  private readonly process: AppServerProcess;

  constructor(
    argv: readonly string[],
    env: NodeJS.ProcessEnv,
    private readonly spec: SessionSpec,
  ) {
    this.process = new AppServerProcess(argv, { cwd: spec.cwd, env, item: (event, item) => (event === "started" ? this.itemStarted(item) : this.itemCompleted(item)) });
  }

  async open(clientVersion: string, resume?: string): Promise<void> {
    const { server } = this.process;
    try {
      await server.initialize({ version: clientVersion });
      const settings = threadSettings(this.spec);
      const { thread } = resume === undefined ? await server.startThread({ ...settings, ephemeral: this.spec.ephemeral === true }) : await server.resumeThread({ threadId: resume, ...settings });
      this.id = thread.id;
      this.threads.add(this.id);
      this.state = "idle";
      if (this.spec.record !== undefined) writeSessionInfo(this.spec.record, { harness: "codex", session_id: this.id, cwd: this.spec.cwd, model: this.spec.model ?? null, account: this.spec.account?.id ?? null, rollout: thread.path ?? null });
    } catch (error) {
      await this.process.stop();
      const { stderr } = this.process;
      throw new Error(`codex: could not open a session: ${error instanceof Error ? error.message : String(error)}${stderr ? `\n${stderr}` : ""}`, { cause: error });
    }
  }

  status(): SessionStatus {
    return this.state !== "closed" && this.process.server.closed !== undefined ? "failed" : this.state;
  }

  on(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(message: string, signal?: AbortSignal): Promise<Turn> {
    const run = this.queue.then(() => this.runTurn(message, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async interrupt(): Promise<void> {
    this.process.server.interrupt();
  }

  async close(options: { force?: boolean } = {}): Promise<void> {
    if (options.force !== true) await this.queue;
    if (this.state === "closed") return;
    this.state = "closed";
    await this.process.stop();
    if (this.spec.record !== undefined) await copyCodexRollouts(codexHome({ ...process.env, ...this.spec.env }), this.threads, this.spec.record);
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private async runTurn(message: string, signal?: AbortSignal): Promise<Turn> {
    const status = this.status();
    if (status === "closed" || status === "failed") throw new Error(`codex session ${this.id} is ${status}`);
    if (signal?.aborted) return { status: "interrupted" };
    const { server } = this.process;
    this.state = "running";
    this.emit({ type: "turn.start", sessionId: this.id });
    const stop = (): void => server.interrupt();
    signal?.addEventListener("abort", stop, { once: true });
    let turn: Turn;
    try {
      turn = turnOf(await server.runTurn([message], this.spec.effort === undefined ? {} : { effort: this.spec.effort as TurnStartParams["effort"] }));
    } catch (error) {
      turn = { status: "failed", error: error instanceof Error ? error.message : String(error) };
    } finally {
      signal?.removeEventListener("abort", stop);
    }
    // close() may have come in between.
    if (this.state === "running") this.state = "idle";
    this.emit({ type: "turn.end", sessionId: this.id, turn });
    return turn;
  }

  private itemStarted(item: ThreadItem): void {
    if (item.type === "commandExecution") this.emit({ type: "tool.before", sessionId: this.id, tool: "shell", callId: item.id, arguments: item.command, source: "native" });
    else if (item.type === "mcpToolCall" && item.server !== BRIDGE_SERVER_NAME) this.emit({ type: "tool.before", sessionId: this.id, tool: `${item.server}.${item.tool}`, callId: item.id, arguments: item.arguments, source: "native" });
  }

  private itemCompleted(item: ThreadItem): void {
    switch (item.type) {
      case "agentMessage":
        this.emit({ type: "message", sessionId: this.id, text: item.text });
        return;
      case "commandExecution":
        this.emit({ type: "tool.after", sessionId: this.id, tool: "shell", callId: item.id, ok: item.exitCode === 0, source: "native" });
        return;
      case "mcpToolCall":
        if (item.server !== BRIDGE_SERVER_NAME) this.emit({ type: "tool.after", sessionId: this.id, tool: `${item.server}.${item.tool}`, callId: item.id, ok: item.error === null, source: "native" });
        return;
      case "fileChange":
        this.emit({ type: "tool.after", sessionId: this.id, tool: "edit", callId: item.id, ok: item.status === "completed", source: "native" });
        return;
      case "collabAgentToolCall":
        for (const agentId of item.receiverThreadIds) {
          if (item.tool === "spawnAgent" && !this.threads.has(agentId)) {
            this.threads.add(agentId);
            this.emit({ type: "subagent.start", sessionId: this.id, agentId });
          }
        }
        return;
      default:
        return;
    }
  }
}

export class CodexHarness implements Harness {
  readonly id = "codex";

  constructor(private readonly options: CodexHarnessOptions = {}) {}

  start(spec: SessionSpec): Promise<Session> {
    return this.open(spec);
  }

  resume(sessionId: string, spec: SessionSpec): Promise<Session> {
    return this.open(spec, sessionId);
  }

  private async open(spec: SessionSpec, resume?: string): Promise<Session> {
    // An API account: the managed provider by `-c`, its key only in the child's environment.
    const accountArgs = spec.account === undefined ? [] : codexProviderArgs(spec.account, CODEX_TOKEN_ENV);
    const env = { ...process.env, ...spec.env, ...(spec.account !== undefined && codexAccountEnv(spec.account)) };
    const session = new CodexSession([this.options.binary ?? "codex", ...accountArgs, "app-server"], env, spec);
    await session.open(this.options.clientVersion ?? "0.1.0", resume);
    return session;
  }

  /**
   * `codex exec` in a compute job, as willmat runs it: the model provider by
   * `-c` overrides with its key in an environment variable, full access inside
   * the job's own sandbox, JSON events on stdout, and `CODEX_HOME` set to the
   * logs directory so the persisted rollout lands where Harbor's converter
   * reads it (`<logsDir>/sessions`).
   */
  headless(spec: HeadlessSpec): HeadlessLaunch {
    const cli = spec.cliPath ?? "codex";
    const overrides = codexProviderArgs(spec.provider, spec.provider.apiKeyEnv, "job");
    const argv = [
      cli, "exec", "--skip-git-repo-check", "-s", "danger-full-access", ...overrides,
      "-m", spec.model,
      ...(spec.effort !== undefined ? ["-c", `model_reasoning_effort=${JSON.stringify(spec.effort)}`] : []),
      "--json", "-C", spec.workdir, "-o", `${spec.logsDir}/final.txt`, "-",
    ];
    const env = { CODEX_HOME: spec.logsDir };
    return {
      harness: this.id,
      cli: { name: "codex" },
      argv,
      stdin: spec.instructionPath,
      env,
      secretEnv: [spec.provider.apiKeyEnv],
      files: {},
      logsDir: spec.logsDir,
      shell: shellLine({ argv, env, stdin: spec.instructionPath, stdout: `${spec.logsDir}/codex.jsonl`, stderr: `${spec.logsDir}/codex.stderr`, mkdir: [spec.logsDir] }),
    };
  }
}
