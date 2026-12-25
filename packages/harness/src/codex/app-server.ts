/**
 * The one client of `codex app-server` in Tack: a connection carrying one
 * thread and its turns, the answers an unattended run gives to server
 * requests, and the child process it talks to. `CodexHarness`, `@tack/codex`
 * and the superagent's Codex driver build on it, so a protocol change or a fix
 * lands once. What a thread runs with (sandbox, approvals, environment) and
 * what a finished turn means to the caller stay with them.
 *
 * Every shape comes from `./protocol/`, generated from the installed Codex by
 * `scripts/codex-protocol.mjs`, so an upgrade that changes the protocol shows
 * up as a type error.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { LineRpc, RpcError, raceAbort, type Params, type RequestOptions } from "../rpc.js";
import type { ApplyPatchApprovalResponse } from "./protocol/ApplyPatchApprovalResponse.js";
import type { ExecCommandApprovalResponse } from "./protocol/ExecCommandApprovalResponse.js";
import type { InitializeParams } from "./protocol/InitializeParams.js";
import type { ServerRequest } from "./protocol/ServerRequest.js";
import type { CommandExecutionRequestApprovalResponse } from "./protocol/v2/CommandExecutionRequestApprovalResponse.js";
import type { DynamicToolCallResponse } from "./protocol/v2/DynamicToolCallResponse.js";
import type { ErrorNotification } from "./protocol/v2/ErrorNotification.js";
import type { FileChangeRequestApprovalResponse } from "./protocol/v2/FileChangeRequestApprovalResponse.js";
import type { ItemCompletedNotification } from "./protocol/v2/ItemCompletedNotification.js";
import type { ItemStartedNotification } from "./protocol/v2/ItemStartedNotification.js";
import type { McpServerElicitationRequestResponse } from "./protocol/v2/McpServerElicitationRequestResponse.js";
import type { PermissionsRequestApprovalResponse } from "./protocol/v2/PermissionsRequestApprovalResponse.js";
import type { ThreadItem } from "./protocol/v2/ThreadItem.js";
import type { ThreadResumeParams } from "./protocol/v2/ThreadResumeParams.js";
import type { ThreadResumeResponse } from "./protocol/v2/ThreadResumeResponse.js";
import type { ThreadStartParams } from "./protocol/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./protocol/v2/ThreadStartResponse.js";
import type { ThreadTokenUsage } from "./protocol/v2/ThreadTokenUsage.js";
import type { ThreadTokenUsageUpdatedNotification } from "./protocol/v2/ThreadTokenUsageUpdatedNotification.js";
import type { TokenUsageBreakdown } from "./protocol/v2/TokenUsageBreakdown.js";
import type { ToolRequestUserInputResponse } from "./protocol/v2/ToolRequestUserInputResponse.js";
import type { Turn } from "./protocol/v2/Turn.js";
import type { TurnCompletedNotification } from "./protocol/v2/TurnCompletedNotification.js";
import type { TurnError } from "./protocol/v2/TurnError.js";
import type { TurnStartParams } from "./protocol/v2/TurnStartParams.js";
import type { TurnStartResponse } from "./protocol/v2/TurnStartResponse.js";

export type { JsonValue } from "./protocol/serde_json/JsonValue.js";
export type { HooksListParams } from "./protocol/v2/HooksListParams.js";
export type { HooksListResponse } from "./protocol/v2/HooksListResponse.js";
export type { ThreadItem, ThreadStartParams, ThreadTokenUsage, TurnError, TurnStartParams };

/** How a turn ended. */
export interface TurnOutcome {
  status: Turn["status"];
  /** The final answer, else the latest partial one, else the latest message without a phase. */
  answer?: string;
  /** The latest message of any phase, for a caller that takes commentary when there is no answer. */
  lastMessage?: string;
  /** With Codex's own error code (`codexErrorInfo`). */
  error?: TurnError;
  /** The thread's running totals. */
  usage?: ThreadTokenUsage;
  /** What this turn alone used. */
  turnUsage?: TokenUsageBreakdown;
}

export interface ConnectionHooks {
  /** An item of the current turn. */
  item?(event: "started" | "completed", item: ThreadItem): void;
  /** Every notification as it arrives, whatever its thread or turn: the server is alive. */
  activity?(method: string): void;
  /** A request that needed a person and was declined. */
  declined?(what: string): void;
}

/** One turn's state. A new object per turn, so nothing of an earlier one can stand in for its id, answer or error. */
interface ActiveTurn {
  id?: string;
  /** Notifications that came before `turn/start` returned the turn's id. */
  early: { method: string; params: Params }[];
  done: PromiseWithResolvers<Turn>;
  /** Interrupted before its id was known. */
  interrupted: boolean;
  over: boolean;
  final?: string;
  partial?: string;
  unphased?: string;
  last?: string;
  error?: TurnError;
  /** The thread's totals when the turn began. */
  base?: TokenUsageBreakdown;
}

/** Codex's error code: the name in `codexErrorInfo`. */
export function turnErrorCode({ codexErrorInfo: info }: TurnError): string | undefined {
  if (info === null || info === undefined) return undefined;
  return typeof info === "string" ? info : Object.keys(info)[0];
}

type Answer =
  | CommandExecutionRequestApprovalResponse
  | FileChangeRequestApprovalResponse
  | PermissionsRequestApprovalResponse
  | ToolRequestUserInputResponse
  | McpServerElicitationRequestResponse
  | DynamicToolCallResponse
  | ApplyPatchApprovalResponse
  | ExecCommandApprovalResponse;

/** The answer to a server request nobody is there for: decline it, and say what was declined. */
export function answerUnattended(request: ServerRequest): { declined: string; answer: Answer } {
  switch (request.method) {
    case "item/commandExecution/requestApproval":
      return { declined: `command: ${request.params.command ?? "(unnamed)"}`, answer: { decision: "decline" } };
    case "item/fileChange/requestApproval":
      return { declined: "file change", answer: { decision: "decline" } };
    case "item/permissions/requestApproval":
      return { declined: "additional permissions", answer: { permissions: {}, scope: "turn" } };
    case "item/tool/requestUserInput":
      return { declined: "user input", answer: { answers: {} } };
    case "mcpServer/elicitation/request":
      return { declined: `MCP input (${request.params.serverName})`, answer: { action: "decline", content: null, _meta: null } };
    case "item/tool/call":
      return { declined: `client tool ${request.params.tool}`, answer: { contentItems: [{ type: "inputText", text: "This client provides no tools." }], success: false } };
    case "applyPatchApproval":
      return { declined: "patch", answer: { decision: "abort" } };
    case "execCommandApproval":
      return { declined: `command: ${request.params.command.join(" ")}`, answer: { decision: "abort" } };
    default:
      throw new RpcError(`unsupported app-server request ${request.method}`, -32601);
  }
}

export class CodexConnection {
  private readonly rpc: LineRpc;
  private threadId?: string;
  private turn?: ActiveTurn;
  private usage?: ThreadTokenUsage;

  constructor(
    stdout: Readable,
    stdin: Writable,
    private readonly hooks: ConnectionHooks = {},
  ) {
    this.rpc = new LineRpc(stdout, stdin, {
      notification: (method, params) => {
        this.hooks.activity?.(method);
        this.observe(method, params);
      },
      request: (method, params) => {
        const { declined, answer } = answerUnattended({ method, params } as ServerRequest);
        this.hooks.declined?.(declined);
        return answer;
      },
      closed: (error) => this.turn?.done.reject(error),
    });
  }

  /** Why the connection is over, once it is. */
  get closed(): Error | undefined {
    return this.rpc.closed;
  }

  request<T>(method: string, params: unknown, options?: RequestOptions): Promise<T> {
    return this.rpc.request<T>(method, params, options);
  }

  /** The `initialize` / `initialized` handshake. */
  async initialize(client: { version: string; name?: string; title?: string }, signal?: AbortSignal): Promise<void> {
    const params: InitializeParams = {
      clientInfo: { name: "tack", title: "Tack", ...client },
      capabilities: { experimentalApi: false, requestAttestation: false },
    };
    await this.rpc.request("initialize", params, { signal });
    this.rpc.notify("initialized");
  }

  async startThread(params: ThreadStartParams, signal?: AbortSignal): Promise<ThreadStartResponse> {
    const response = await this.rpc.request<ThreadStartResponse>("thread/start", params, { signal });
    this.threadId = response.thread.id;
    return response;
  }

  async resumeThread(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
    // Known before the answer: Codex may report the thread's usage so far along with it.
    this.threadId = params.threadId;
    const response = await this.rpc.request<ThreadResumeResponse>("thread/resume", { ...params, excludeTurns: true });
    this.threadId = response.thread.id;
    return response;
  }

  /**
   * Run one turn to its end. An `interrupt()` still settles it, as Codex
   * reports it; an abort of `signal` interrupts and rejects at once.
   */
  async runTurn(texts: readonly string[], options: Omit<TurnStartParams, "threadId" | "input"> = {}, signal?: AbortSignal): Promise<TurnOutcome> {
    if (this.threadId === undefined) throw new Error("codex: no thread; start or resume one first");
    signal?.throwIfAborted();
    const turn: ActiveTurn = { early: [], done: Promise.withResolvers<Turn>(), interrupted: false, over: false, base: this.usage?.total };
    // It can be rejected while nothing waits for it (turn/start itself failed, or the caller left).
    turn.done.promise.catch(() => {});
    this.turn = turn;
    const params: TurnStartParams = { ...options, threadId: this.threadId, input: texts.map((text) => ({ type: "text", text, text_elements: [] })) };
    try {
      const running = this.startTurn(turn, params);
      const ended = await (signal === undefined ? running : raceAbort(running, signal, () => this.interrupt()));
      const { answer, lastMessage } = this.progress();
      const error = ended.error ?? (ended.status === "completed" ? undefined : turn.error);
      return {
        status: ended.status,
        ...(answer !== undefined && { answer }),
        ...(lastMessage !== undefined && { lastMessage }),
        ...(error !== undefined && { error }),
        ...(this.usage !== undefined && { usage: this.usage }),
        ...(this.usage !== undefined && turn.base !== undefined && { turnUsage: minus(this.usage.total, turn.base) }),
      };
    } finally {
      turn.over = true;
    }
  }

  /** What the current (or last) turn has said so far. */
  progress(): Pick<TurnOutcome, "answer" | "lastMessage"> {
    const said = (text: string | undefined): string | undefined => (text === undefined || text.trim() === "" ? undefined : text);
    const { final, partial, unphased, last } = this.turn ?? {};
    return { answer: said(final ?? partial ?? unphased), lastMessage: said(last) };
  }

  /** Ask Codex to stop the running turn; one still starting is stopped as soon as its id is known. */
  interrupt(): void {
    const turn = this.turn;
    if (turn === undefined || turn.interrupted || turn.over) return;
    turn.interrupted = true;
    if (turn.id !== undefined) this.sendInterrupt(turn.id);
  }

  /** The connection is over (the process exited, or the owner is done): everything pending fails with `reason`. */
  close(reason: Error = new Error("codex: the connection was closed")): void {
    this.rpc.fail(reason);
  }

  private async startTurn(turn: ActiveTurn, params: TurnStartParams): Promise<Turn> {
    const started = await this.rpc.request<TurnStartResponse>("turn/start", params);
    turn.id = started.turn.id;
    if (turn.interrupted) this.sendInterrupt(turn.id);
    if (this.turn === turn) for (const { method, params: early } of turn.early.splice(0)) this.observe(method, early);
    return turn.done.promise;
  }

  /** Best effort: stopping the process stays authoritative. */
  private sendInterrupt(turnId: string): void {
    this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId }).catch(() => {});
  }

  private observe(method: string, params: Params): void {
    if (params.threadId !== undefined && params.threadId !== this.threadId) return;
    const turn = this.turn;
    const turnId = params.turnId ?? (params.turn as { id?: unknown } | undefined)?.id;
    if (turn !== undefined && turn.id === undefined && !turn.over && turnId !== undefined) {
      turn.early.push({ method, params });
      return;
    }
    const current = turn !== undefined && turnId === turn.id;
    if (method === "thread/tokenUsage/updated") {
      // Outside the current turn (reported on resume, or late) it only moves the base the next turn counts from.
      const { tokenUsage } = params as ThreadTokenUsageUpdatedNotification;
      if (current) turn.base ??= minus(tokenUsage.total, tokenUsage.last ?? tokenUsage.total);
      else if (turn !== undefined && !turn.over) turn.base = tokenUsage.total;
      this.usage = tokenUsage;
      return;
    }
    if (!current) return;
    switch (method) {
      case "item/started":
        this.hooks.item?.("started", (params as ItemStartedNotification).item);
        return;
      case "item/completed": {
        const { item } = params as ItemCompletedNotification;
        if (item.type === "agentMessage") {
          turn.last = item.text;
          if (item.phase === "final_answer") turn.final = item.text;
          else if (item.phase === "partial_answer") turn.partial = item.text;
          else if (item.phase === null || item.phase === undefined) turn.unphased = item.text;
        }
        this.hooks.item?.("completed", item);
        return;
      }
      case "error": {
        const notice = params as ErrorNotification;
        if (!notice.willRetry) turn.error = notice.error;
        return;
      }
      case "turn/completed":
        turn.done.resolve((params as TurnCompletedNotification).turn);
        return;
      default:
        return;
    }
  }
}

function minus(total: TokenUsageBreakdown, base: TokenUsageBreakdown): TokenUsageBreakdown {
  return Object.fromEntries(Object.entries(total).map(([key, value]) => [key, value - (base[key as keyof TokenUsageBreakdown] ?? 0)])) as TokenUsageBreakdown;
}

export interface AppServerOptions extends ConnectionHooks {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stderr?(text: string): void;
}

/** After its input ends the server gets this long to leave, then SIGTERM, then SIGKILL. */
const TERM_MS = 1000;
const KILL_MS = 5000;
/** Bytes of stderr kept for a failure to start. */
const STDERR_TAIL = 4000;

/** A `codex app-server` child of this process with its connection. */
export class AppServerProcess {
  readonly server: CodexConnection;
  /** The end of what it wrote to stderr. */
  stderr = "";
  private readonly child: ChildProcess;
  private readonly exited: Promise<void>;

  constructor(argv: readonly string[], options: AppServerOptions) {
    const [command = "", ...args] = argv;
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.server = new CodexConnection(child.stdout, child.stdin, options);
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.stderr = `${this.stderr}${text}`.slice(-STDERR_TAIL);
      options.stderr?.(text);
    });
    this.exited = new Promise((resolve) => {
      child.on("error", (error) => {
        this.server.close(error);
        if (child.pid === undefined) resolve();
      });
      child.once("exit", (code, signal) => {
        const reason = new Error(`codex app-server exited (${signal ?? `code ${code}`})`);
        // What it wrote last may still be in the pipe: "close" comes once that is read, unless a grandchild holds the pipe.
        const timer = setTimeout(() => this.server.close(reason), 500);
        child.once("close", () => {
          clearTimeout(timer);
          this.server.close(reason);
        });
        resolve();
      });
    });
  }

  /** Stop it and wait until it is gone, so its transcript is complete. */
  async stop(): Promise<void> {
    this.child.stdin?.end();
    const timers = [setTimeout(() => this.child.kill("SIGTERM"), TERM_MS), setTimeout(() => this.child.kill("SIGKILL"), KILL_MS)];
    await this.exited;
    for (const timer of timers) clearTimeout(timer);
    this.server.close();
  }
}
