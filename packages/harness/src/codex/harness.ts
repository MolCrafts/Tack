/**
 * The Codex harness: a persisted Codex thread over the official
 * `codex app-server` protocol (types generated from the release in use, see
 * `scripts/codex-protocol.mjs`), with the plugins' tools mounted as the MCP
 * server `tack`, and a headless `codex exec` description for compute jobs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { BRIDGE_SERVER_NAME } from "../bridge.js";
import { codexHome, copyCodexRollouts, writeSessionInfo } from "../record.js";
import { CODEX_TOKEN_ENV, codexAccountEnv, codexProviderArgs } from "../account.js";
import { LineRpc } from "../rpc.js";
import type { Harness, HarnessEvent, HeadlessLaunch, HeadlessSpec, Permissions, Session, SessionSpec, SessionStatus, Turn, TurnUsage } from "../types.js";
import { shellLine } from "../shell.js";
import type { InitializeParams } from "./protocol/InitializeParams.js";
import type { ItemCompletedNotification } from "./protocol/v2/ItemCompletedNotification.js";
import type { ItemStartedNotification } from "./protocol/v2/ItemStartedNotification.js";
import type { SandboxMode } from "./protocol/v2/SandboxMode.js";
import type { ThreadItem } from "./protocol/v2/ThreadItem.js";
import type { ThreadResumeParams } from "./protocol/v2/ThreadResumeParams.js";
import type { ThreadResumeResponse } from "./protocol/v2/ThreadResumeResponse.js";
import type { ThreadStartParams } from "./protocol/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./protocol/v2/ThreadStartResponse.js";
import type { ThreadTokenUsageUpdatedNotification } from "./protocol/v2/ThreadTokenUsageUpdatedNotification.js";
import type { TurnCompletedNotification } from "./protocol/v2/TurnCompletedNotification.js";
import type { TurnStartParams } from "./protocol/v2/TurnStartParams.js";
import type { TurnStartResponse } from "./protocol/v2/TurnStartResponse.js";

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

function usageOf(notice: ThreadTokenUsageUpdatedNotification): TurnUsage {
  const total = notice.tokenUsage.total;
  return { inputTokens: total.inputTokens, cachedInputTokens: total.cachedInputTokens, outputTokens: total.outputTokens };
}

class CodexSession implements Session {
  readonly harness = "codex";
  id = "";
  private state: SessionStatus = "starting";
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private turnId?: string;
  private turnDone?: PromiseWithResolvers<TurnCompletedNotification>;
  private answer?: string;
  private usage?: TurnUsage;
  private lastError?: string;
  /** This thread and every thread it spawned, for the record. */
  readonly threads = new Set<string>();
  rolloutPath?: string;

  constructor(
    private readonly child: ChildProcess,
    private readonly rpc: LineRpc,
    private readonly spec: SessionSpec,
  ) {
    rpc.onNotification((method, params) => this.observe(method, params));
    rpc.onRequest(async (method, params) => this.answerRequest(method, params));
    child.on("exit", (code, signal) => {
      const error = new Error(`codex app-server exited (${signal ?? code})`);
      rpc.fail(error);
      this.turnDone?.reject(error);
      if (this.state !== "closed") this.state = "failed";
    });
  }

  async open(clientVersion: string, resume?: string): Promise<void> {
    const init: InitializeParams = {
      clientInfo: { name: "tack", title: "Tack", version: clientVersion },
      capabilities: { experimentalApi: false, requestAttestation: false },
    } as InitializeParams;
    await this.rpc.request("initialize", init);
    this.rpc.notify("initialized");
    const settings = threadSettings(this.spec);
    if (resume === undefined) {
      const response = await this.rpc.request<ThreadStartResponse>("thread/start", { ...settings, ephemeral: false } satisfies ThreadStartParams);
      this.id = response.thread.id;
      this.rolloutPath = response.thread.path ?? undefined;
    } else {
      const response = await this.rpc.request<ThreadResumeResponse>("thread/resume", { threadId: resume, ...settings, excludeTurns: true } satisfies ThreadResumeParams);
      this.id = response.thread.id;
      this.rolloutPath = response.thread.path ?? undefined;
    }
    this.threads.add(this.id);
    this.state = "idle";
    writeSessionInfo(this.spec.record, { harness: "codex", session_id: this.id, cwd: this.spec.cwd, model: this.spec.model ?? null, account: this.spec.account?.id ?? null, rollout: this.rolloutPath ?? null });
  }

  status(): SessionStatus {
    return this.state;
  }

  on(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(message: string): Promise<Turn> {
    const run = this.queue.then(() => this.runTurn(message));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async interrupt(): Promise<void> {
    if (this.turnId === undefined) return;
    await this.rpc.request("turn/interrupt", { threadId: this.id, turnId: this.turnId }).catch(() => undefined);
  }

  async close(options: { force?: boolean } = {}): Promise<void> {
    if (this.state === "closed") return;
    if (options.force !== true) await this.queue;
    this.state = "closed";
    this.child.stdin?.end();
    this.child.kill("SIGTERM");
    copyCodexRollouts(codexHome({ ...process.env, ...this.spec.env }), this.threads, this.spec.record);
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private async runTurn(message: string): Promise<Turn> {
    if (this.state === "closed" || this.state === "failed") throw new Error(`codex session ${this.id} is ${this.state}`);
    this.state = "running";
    this.answer = undefined;
    this.lastError = undefined;
    this.turnDone = Promise.withResolvers<TurnCompletedNotification>();
    this.emit({ type: "turn.start", sessionId: this.id });
    const params: TurnStartParams = {
      threadId: this.id,
      input: [{ type: "text", text: message, text_elements: [] }],
      ...(this.spec.effort !== undefined && { effort: this.spec.effort as TurnStartParams["effort"] }),
    };
    try {
      const started = await this.rpc.request<TurnStartResponse>("turn/start", params);
      this.turnId = started.turn.id;
      const done = await this.turnDone.promise;
      const status = done.turn.status === "completed" ? "completed" : done.turn.status === "interrupted" ? "interrupted" : "failed";
      const error = done.turn.error?.message ?? (status === "failed" ? this.lastError : undefined);
      const turn: Turn = { status, ...(this.answer !== undefined && { answer: this.answer }), ...(error !== undefined && { error }), ...(this.usage !== undefined && { usage: this.usage }) };
      this.state = "idle";
      this.emit({ type: "turn.end", sessionId: this.id, turn });
      return turn;
    } catch (error) {
      if (this.state === "running") this.state = "idle";
      const turn: Turn = { status: "failed", error: error instanceof Error ? error.message : String(error) };
      this.emit({ type: "turn.end", sessionId: this.id, turn });
      return turn;
    } finally {
      this.turnId = undefined;
      this.turnDone = undefined;
    }
  }

  private observe(method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    switch (method) {
      case "item/started":
        if (threadId === this.id) this.itemStarted((params as ItemStartedNotification).item);
        return;
      case "item/completed":
        if (threadId === this.id) this.itemCompleted((params as ItemCompletedNotification).item);
        return;
      case "thread/tokenUsage/updated":
        if (threadId === this.id) this.usage = usageOf(params as ThreadTokenUsageUpdatedNotification);
        return;
      case "error":
        if (threadId === this.id && (params as { willRetry?: boolean }).willRetry !== true) {
          this.lastError = (params as { error?: { message?: string } }).error?.message;
        }
        return;
      case "turn/completed": {
        const notice = params as TurnCompletedNotification;
        if (threadId === this.id && (this.turnId === undefined || notice.turn.id === this.turnId)) this.turnDone?.resolve(notice);
        return;
      }
      default:
        return;
    }
  }

  private itemStarted(item: ThreadItem): void {
    if (item.type === "commandExecution") this.emit({ type: "tool.before", sessionId: this.id, tool: "shell", callId: item.id, arguments: item.command, source: "native" });
    else if (item.type === "mcpToolCall" && item.server !== BRIDGE_SERVER_NAME) this.emit({ type: "tool.before", sessionId: this.id, tool: `${item.server}.${item.tool}`, callId: item.id, arguments: item.arguments, source: "native" });
  }

  private itemCompleted(item: ThreadItem): void {
    switch (item.type) {
      case "agentMessage":
        if (item.phase === "final_answer" || item.phase === null || this.answer === undefined) this.answer = item.text;
        this.emit({ type: "message", sessionId: this.id, text: item.text });
        return;
      case "commandExecution":
        this.emit({ type: "tool.after", sessionId: this.id, tool: "shell", callId: item.id, ok: item.exitCode === 0, source: "native" });
        return;
      case "mcpToolCall":
        if (item.server !== BRIDGE_SERVER_NAME) this.emit({ type: "tool.after", sessionId: this.id, tool: `${item.server}.${item.tool}`, callId: item.id, ok: item.error === null, source: "native" });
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

  /** The thread never asks (approval policy `never`); anything that would need a person is declined. */
  private answerRequest(method: string, _params: Record<string, unknown>): unknown {
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        return { decision: "decline" };
      case "item/permissions/requestApproval":
        return { permissions: {}, scope: "turn" };
      case "item/tool/requestUserInput":
        return { answers: {} };
      case "mcpServer/elicitation/request":
        return { action: "decline", content: null, _meta: null };
      case "item/tool/call":
        return { contentItems: [{ type: "inputText", text: "This client provides no dynamic tools." }], success: false };
      case "applyPatchApproval":
      case "execCommandApproval":
        return { decision: "abort" };
      default:
        throw new Error(`unsupported app-server request ${method}`);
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
    const child = spawn(this.options.binary ?? "codex", [...accountArgs, "app-server"], { cwd: spec.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-4000);
    });
    const failed = new Promise<never>((_, reject) => child.once("error", reject));
    const session = new CodexSession(child, new LineRpc(child.stdout!, child.stdin!), spec);
    try {
      await Promise.race([session.open(this.options.clientVersion ?? "0.1.0", resume), failed]);
    } catch (error) {
      child.kill("SIGTERM");
      throw new Error(`codex: could not open a session: ${error instanceof Error ? error.message : String(error)}${stderr ? `\n${stderr}` : ""}`, { cause: error });
    }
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
