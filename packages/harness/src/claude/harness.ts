/**
 * The Claude Code harness: one Claude Code session through the Claude Agent SDK
 * in streaming-input mode (one user message per turn), the plugins' tools
 * mounted as the MCP server `tack`, roles as the SDK's own agents, and a
 * headless `claude -p` description for compute jobs.
 */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { query, type Options, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { BRIDGE_SERVER_NAME } from "../bridge.js";
import { claudeConfigDir, copyClaudeSession, writeSessionInfo } from "../record.js";
import { shellLine } from "../shell.js";
import { claudeAccountEnv } from "../account.js";
import type { Harness, HarnessEvent, HeadlessLaunch, HeadlessSpec, Session, SessionSpec, SessionStatus, Turn } from "../types.js";

export interface ClaudeHarnessOptions {
  /** The Claude Code CLI the SDK runs; default `claude` on `PATH`. */
  binary?: string;
}

const PLUGIN_TOOL_PREFIX = `mcp__${BRIDGE_SERVER_NAME}__`;
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

/** A queue the SDK reads user messages from; each `push` is one turn. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiter?: (result: IteratorResult<SDKUserMessage>) => void;
  private ended = false;

  push(message: SDKUserMessage): void {
    if (this.waiter !== undefined) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter({ value: message, done: false });
    } else this.items.push(message);
  }

  end(): void {
    this.ended = true;
    this.waiter?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiter = resolve));
      },
    };
  }
}

/** The CLI's path as a login shell finds it. */
async function resolveBinary(binary: string): Promise<string> {
  if (binary.includes("/")) return binary;
  return (await promisify(execFile)("bash", ["-lc", `command -v ${binary}`])).stdout.trim();
}

/** How long a closing session gets to end by itself, and then to stop. */
const CLOSE_MS = 10_000;
const STOP_MS = 5000;

class ClaudeSession implements Session {
  readonly harness = "claude-code";
  private state: SessionStatus = "idle";
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly inbox = new Inbox();
  private queue: Promise<unknown> = Promise.resolve();
  private turnDone?: PromiseWithResolvers<Turn>;
  private readonly stream: Query;
  private readonly openTools = new Map<string, { tool: string; subagent: boolean }>();
  private readonly pump: Promise<void>;

  constructor(
    readonly id: string,
    private readonly spec: SessionSpec,
    binary: string,
    resume: boolean,
  ) {
    const options: Options = {
      cwd: spec.cwd,
      ...(spec.model !== undefined && { model: spec.model }),
      ...(spec.effort !== undefined && { effort: spec.effort as Options["effort"] }),
      systemPrompt: { type: "preset", preset: "claude_code", append: spec.instructions },
      ...(spec.toolsUrl !== undefined && { mcpServers: { [BRIDGE_SERVER_NAME]: { type: "http", url: spec.toolsUrl } } }),
      // Unattended: nobody answers a prompt. Through the SDK's own permission
      // callback every tool call is allowed (as Codex's `never` + its sandbox
      // level); read-only sessions stay in plan mode.
      permissionMode: spec.permissions === "read-only" ? "plan" : "default",
      ...(spec.permissions !== "read-only" && { canUseTool: async (_tool: string, input: Record<string, unknown>) => ({ behavior: "allow" as const, updatedInput: input }) }),
      ...(spec.roles !== undefined && spec.roles.length > 0 && {
        agents: Object.fromEntries(spec.roles.map((role) => [role.name, { description: role.description, prompt: role.instructions, ...(role.model !== undefined && { model: role.model }) }])),
      }),
      ...(resume ? { resume: id } : { sessionId: id }),
      ...(spec.ephemeral === true && { persistSession: false }),
      env: { ...(process.env as Record<string, string>), ...spec.env, ...(spec.account !== undefined && claudeAccountEnv(spec.account, spec.account.token)) },
      pathToClaudeCodeExecutable: binary,
      settingSources: [],
    };
    this.stream = query({ prompt: this.inbox, options });
    this.pump = this.read();
    if (spec.record !== undefined) writeSessionInfo(spec.record, { harness: "claude-code", session_id: id, cwd: spec.cwd, model: spec.model ?? null, account: spec.account?.id ?? null });
  }

  status(): SessionStatus {
    return this.state;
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
    if (this.state === "running") await this.stream.interrupt().catch(() => undefined);
  }

  async close(options: { force?: boolean } = {}): Promise<void> {
    if (options.force !== true) await this.queue;
    if (this.state === "closed") return;
    this.state = "closed";
    this.inbox.end();
    if (options.force !== true) await this.ended(CLOSE_MS);
    this.stream.close();
    await this.ended(STOP_MS);
    if (this.spec.record !== undefined) await copyClaudeSession(claudeConfigDir({ ...process.env, ...this.spec.env }), this.spec.cwd, this.id, this.spec.record);
  }

  /** Wait for the stream to end, at most `ms`. */
  private async ended(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.pump, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private async runTurn(message: string, signal?: AbortSignal): Promise<Turn> {
    if (this.state === "closed" || this.state === "failed") throw new Error(`claude-code session ${this.id} is ${this.state}`);
    if (signal?.aborted) return { status: "interrupted" };
    this.state = "running";
    const done = (this.turnDone = Promise.withResolvers<Turn>());
    this.emit({ type: "turn.start", sessionId: this.id });
    this.inbox.push({ type: "user", message: { role: "user", content: message }, parent_tool_use_id: null } as SDKUserMessage);
    const stop = (): void => void this.interrupt();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      return await done.promise;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  private settle(turn: Turn): void {
    if (this.state === "running") this.state = "idle";
    this.emit({ type: "turn.end", sessionId: this.id, turn });
    this.turnDone?.resolve(turn);
    this.turnDone = undefined;
  }

  private async read(): Promise<void> {
    try {
      for await (const message of this.stream) this.observe(message);
      if (this.turnDone !== undefined) this.settle({ status: "failed", error: "Claude Code ended the session" });
    } catch (error) {
      this.state = "failed";
      if (this.turnDone !== undefined) this.settle({ status: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  }

  private observe(message: SDKMessage): void {
    switch (message.type) {
      case "assistant": {
        if (message.parent_tool_use_id !== null) return;
        for (const block of message.message.content) {
          if (block.type === "text" && block.text.trim() !== "") this.emit({ type: "message", sessionId: this.id, text: block.text });
          if (block.type !== "tool_use") continue;
          const subagent = SUBAGENT_TOOLS.has(block.name);
          this.openTools.set(block.id, { tool: block.name, subagent });
          if (subagent) this.emit({ type: "subagent.start", sessionId: this.id, agentId: block.id, role: (block.input as { subagent_type?: string }).subagent_type });
          else if (!block.name.startsWith(PLUGIN_TOOL_PREFIX)) this.emit({ type: "tool.before", sessionId: this.id, tool: block.name, callId: block.id, arguments: block.input, source: "native" });
        }
        return;
      }
      case "user": {
        if (message.parent_tool_use_id !== null || typeof message.message.content === "string") return;
        for (const block of message.message.content) {
          if (block.type !== "tool_result") continue;
          const open = this.openTools.get(block.tool_use_id);
          if (open === undefined) continue;
          this.openTools.delete(block.tool_use_id);
          if (open.subagent) this.emit({ type: "subagent.end", sessionId: this.id, agentId: block.tool_use_id });
          else if (!open.tool.startsWith(PLUGIN_TOOL_PREFIX)) this.emit({ type: "tool.after", sessionId: this.id, tool: open.tool, callId: block.tool_use_id, ok: block.is_error !== true, source: "native" });
        }
        return;
      }
      case "result": {
        const usage = message.usage as { input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number } | undefined;
        const turnUsage = { inputTokens: usage?.input_tokens, cachedInputTokens: usage?.cache_read_input_tokens, outputTokens: usage?.output_tokens };
        if (message.subtype === "success") this.settle({ status: message.is_error ? "failed" : "completed", answer: message.result, usage: turnUsage, ...(message.is_error && { error: message.result }) });
        else this.settle({ status: message.stop_reason === "interrupted" ? "interrupted" : "failed", error: message.subtype, usage: turnUsage });
        return;
      }
      default:
        return;
    }
  }
}

export class ClaudeCodeHarness implements Harness {
  readonly id = "claude-code";
  private found?: Promise<string>;

  constructor(private readonly options: ClaudeHarnessOptions = {}) {}

  async start(spec: SessionSpec): Promise<Session> {
    return new ClaudeSession(randomUUID(), spec, await this.cli(), false);
  }

  async resume(sessionId: string, spec: SessionSpec): Promise<Session> {
    return new ClaudeSession(sessionId, spec, await this.cli(), true);
  }

  /** Looked up once per harness; a failed lookup is tried again by the next session. */
  private cli(): Promise<string> {
    const found = (this.found ??= resolveBinary(this.options.binary ?? "claude"));
    found.catch(() => (this.found = undefined));
    return found;
  }

  /**
   * `claude -p` in a compute job, as Harbor runs Claude Code: stream-json on
   * stdout, permissions skipped inside the job's own sandbox, and
   * `CLAUDE_CONFIG_DIR` at `<logsDir>/sessions` so the session transcript lands
   * where Harbor's converter reads it.
   */
  headless(spec: HeadlessSpec): HeadlessLaunch {
    const cli = spec.cliPath ?? "claude";
    const argv = [
      cli, "-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions",
      "--model", spec.model,
      ...(spec.effort !== undefined ? ["--effort", spec.effort] : []),
    ];
    // The token stays in the job's secret variable; the shell copies it into the variable Claude Code reads.
    const { ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _token, ...route } = claudeAccountEnv(spec.provider, "");
    const env = { CLAUDE_CONFIG_DIR: `${spec.logsDir}/sessions`, IS_SANDBOX: "1", ...route };
    const target = spec.provider.authHeader === "x-api-key" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
    const prelude = [`cd ${spec.workdir}`, ...(spec.provider.apiKeyEnv === target ? [] : [`export ${target}="$${spec.provider.apiKeyEnv}"`])];
    return {
      harness: this.id,
      cli: { name: "claude" },
      argv,
      stdin: spec.instructionPath,
      env,
      secretEnv: [spec.provider.apiKeyEnv],
      files: {},
      logsDir: spec.logsDir,
      shell: shellLine({ argv, env, stdin: spec.instructionPath, stdout: `${spec.logsDir}/claude-code.txt`, stderr: `${spec.logsDir}/claude-code.stderr`, mkdir: [`${spec.logsDir}/sessions`], prelude }),
    };
  }
}
