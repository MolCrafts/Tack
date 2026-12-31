/**
 * The harness layer's contract (docs/specs/taskforge.md §4).
 *
 * A harness runs an agent: interactively on the host (`start` / `resume`), or
 * as a pure-data description of an official agent CLI run that a compute job
 * executes without Tack (`headless`). Plugins never see a harness SDK; they
 * register tools, instructions and roles on the host, and the host hands them
 * to whichever harness the session uses.
 */

/** A JSON value. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** What a tool's `execute` sees of its call. */
export interface ToolCallContext {
  signal: AbortSignal;
  /** The harness session the call came from. */
  sessionId: string;
}

/**
 * A tool as DSH plugins register it (`ctx.tools.register(...)`): name,
 * description, JSON Schema parameters, `execute`, and optionally `output.render`
 * turning the value into model-facing content. Only these fields are used.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output?: {
    render?: (args: never, value: never) => readonly { type: string; text?: string }[];
  };
  execute(args: never, context: ToolCallContext): unknown;
}

/** A subagent role a plugin declares; each harness creates it its own way. */
export interface RoleSpec {
  name: string;
  description: string;
  instructions: string;
  model?: string;
}

/**
 * What the agent's own tools may change. Every engine enforces the level, and
 * refuses to run where it cannot; none runs wider than asked.
 *
 * - `read-only`: nothing. No native tool writes a file.
 * - `workspace-write`: the working directory and the temporary directories.
 * - `full`: no limit.
 *
 * The plugins' tools (`SessionSpec.toolsUrl`) are the host's: they work at every
 * level, under the host's own policy.
 */
export type Permissions = "full" | "workspace-write" | "read-only";

/**
 * A model account a session runs on, as wagent's API accounts: an endpoint and
 * its credential. The credential only reaches the harness process's
 * environment — never argv, a config file or the record. Without an account a
 * session uses the CLI's own login.
 */
export interface Account {
  /** Name for logs and records (never the credential). */
  id: string;
  /** Codex: an OpenAI Responses base URL (`…/v1`); Claude Code: an Anthropic Messages base URL. */
  baseUrl: string;
  token: string;
  /** How the credential is sent; default bearer (`Authorization`). */
  authHeader?: "bearer" | "x-api-key";
  /** An internal gateway (e.g. WQ/WILL): Claude Code runs with its own gateway compatibility switches. */
  gateway?: boolean;
}

/** Everything a session needs; the host fills `tools`, `instructions` and `roles` from the plugins. */
export interface SessionSpec {
  cwd: string;
  model?: string;
  effort?: string;
  instructions: string;
  /** URL of the MCP endpoint that serves the plugins' tools for this session. */
  toolsUrl?: string;
  permissions: Permissions;
  roles?: readonly RoleSpec[];
  env?: Record<string, string>;
  /** The model account; absent: the CLI's own login. */
  account?: Account;
  /**
   * The session's record directory, laid out as Harbor's agent logs directory
   * (`sessions/...`), so Harbor's own converter turns it into ATIF. Absent: no
   * copy, the conversation is in the harness's own session store only.
   */
  record?: string;
  /** Nobody resumes this session: the harness keeps nothing of it either. */
  ephemeral?: boolean;
}

/**
 * How a turn ended: `completed`, the agent finished it; `interrupted`, it was
 * stopped (`interrupt()` or the signal of `send`), whatever the engine calls
 * that; `failed`, everything else.
 */
export type TurnStatus = "completed" | "interrupted" | "failed";

/** What one turn used, counted the same for every engine. */
export interface TurnUsage {
  /** All input tokens, those read from and written to the prompt cache included. */
  inputTokens?: number;
  /** The part of `inputTokens` read from the cache. */
  cachedInputTokens?: number;
  /** The part of `inputTokens` written to the cache, where the engine tells. */
  cacheWriteInputTokens?: number;
  outputTokens?: number;
}

export interface Turn {
  status: TurnStatus;
  /** The agent's final message of the turn; never the text of an error. */
  answer?: string;
  /** Why a failed turn failed, in the engine's own words. */
  error?: string;
  /** The engine's own code for the error (Codex's `codexErrorInfo`, Claude Code's message error or terminal reason), when it gives one. */
  errorCode?: string;
  /** What this turn alone used. */
  usage?: TurnUsage;
}

/** `failed`: the engine is gone; the session takes no more messages, and `Harness.resume` may continue it. */
export type SessionStatus = "starting" | "idle" | "running" | "closed" | "failed";

/** One thing that happened in a session, in harness-neutral terms. */
export type HarnessEvent =
  | { type: "turn.start"; sessionId: string }
  | { type: "turn.end"; sessionId: string; turn: Turn }
  | { type: "tool.before"; sessionId: string; tool: string; callId: string; arguments?: unknown; source: "plugin" | "native" }
  | { type: "tool.after"; sessionId: string; tool: string; callId: string; ok: boolean; source: "plugin" | "native" }
  | { type: "subagent.start"; sessionId: string; agentId: string; role?: string }
  | { type: "subagent.end"; sessionId: string; agentId: string }
  | { type: "message"; sessionId: string; text: string };

export interface Session {
  readonly id: string;
  readonly harness: string;
  /**
   * Send one user message; resolves when that turn ends. Messages queue while a
   * turn runs. An abort of `signal` stops this message's turn whenever it comes:
   * still queued, it never runs; running, it is interrupted.
   */
  send(message: string, signal?: AbortSignal): Promise<Turn>;
  interrupt(): Promise<void>;
  status(): SessionStatus;
  /** Subscribe to events; returns an unsubscribe function. */
  on(listener: (event: HarnessEvent) => void): () => void;
  /**
   * Stop, and copy the harness's native transcript into the record directory, if there is one.
   * By default it waits for queued turns; `force` stops now (the harness's own
   * session store keeps the conversation for a later resume).
   */
  close(options?: { force?: boolean }): Promise<void>;
}

/** A model endpoint for a headless run; the credential is named, never inlined. */
export interface ModelProvider {
  /** OpenAI-compatible (Codex) or Anthropic-compatible (Claude Code) base URL. */
  baseUrl: string;
  /** Environment variable the job's secret is exposed as. */
  apiKeyEnv: string;
  /** Codex only: wire API, default `responses`. */
  wireApi?: "responses" | "chat";
  /** How the credential is sent; default bearer. */
  authHeader?: "bearer" | "x-api-key";
  /** An internal gateway (Claude Code gateway compatibility switches). */
  gateway?: boolean;
}

export interface HeadlessSpec {
  model: string;
  effort?: string;
  /** Where the task's instruction is inside the job, e.g. `/app/instruction.md`. */
  instructionPath: string;
  /** Working directory inside the job, e.g. `/app`. */
  workdir: string;
  /** Where the agent's logs go inside the job (Harbor's agent logs dir), e.g. `/logs/agent`. */
  logsDir: string;
  provider: ModelProvider;
  /** Where the job finds the CLI; default: the CLI's name on `PATH`. */
  cliPath?: string;
}

/**
 * A pure-data description of one official agent CLI run inside a compute job.
 * Nothing in it refers to Tack: the job runs `argv` with `env`, the instruction
 * on stdin, and leaves the CLI's own logs under `logsDir`.
 */
export interface HeadlessLaunch {
  harness: string;
  cli: { name: string; version?: string };
  argv: string[];
  /** File whose contents are the CLI's stdin. */
  stdin: string;
  env: Record<string, string>;
  /** Environment variables the job must receive from its secret store. */
  secretEnv: string[];
  /** Files the job must contain before `argv` runs (path → contents). */
  files: Record<string, string>;
  /** Harbor agent logs directory; Harbor's converter reads `<logsDir>/sessions`. */
  logsDir: string;
  /** One shell line equivalent to the above, for job systems that take a command string. */
  shell: string;
}

export interface Harness {
  readonly id: string;
  start(spec: SessionSpec): Promise<Session>;
  /**
   * Continue a session of an earlier process. Rejects when the engine no longer
   * has the conversation, so the caller can start a new one. Both engines keep
   * the instructions a conversation began with: changed `instructions` have to
   * be told in a message too.
   */
  resume(sessionId: string, spec: SessionSpec): Promise<Session>;
  headless(spec: HeadlessSpec): HeadlessLaunch;
}
