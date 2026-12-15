/**
 * Codex through `codex app-server` (newline-delimited JSON-RPC over stdio),
 * the way Symphony drives it: initialize, `thread/start` or `thread/resume`
 * with the workspace as cwd, then one `turn/start` per turn on the same
 * thread while the process stays up. Unattended: approvals are `never`, the
 * sandbox comes from WORKFLOW.md (workspace-write by default), and any server
 * request that would need a person is declined.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { workerEnv } from "../util/exec.js";
import type { OpenSpec, TurnResult, WorkerDriver, WorkerSession } from "./types.js";

type Params = Record<string, unknown>;

interface RpcMessage {
  id?: number;
  method?: string;
  params?: Params;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface TurnInfo {
  id?: string;
  status?: string;
  error?: { message?: string } | null;
}

/** The fields of app-server notifications this client reads. */
interface Notice {
  threadId?: string;
  turnId?: string;
  turn?: TurnInfo;
  item?: { type?: string; phase?: string | null; text?: string; command?: string; changes?: { path: string }[] };
  willRetry?: boolean;
  error?: { message?: string };
  tokenUsage?: { total?: { inputTokens?: number; outputTokens?: number } };
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class JsonRpcLines {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private notificationHandler: (method: string, params: Params) => void = () => {};
  private requestHandler: (method: string, params: Params) => unknown = () => {
    throw new Error("no handler");
  };
  private closedError?: Error;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.onLine(line));
    child.on("close", (code, signal) => this.failAll(new Error(`codex app-server exited (${signal ?? `code ${code}`})`)));
    child.on("error", (error) => this.failAll(error));
    // A server that exits mid-write closes the pipe; "close" fails the pending requests.
    child.stdin.on("error", () => {});
  }

  onNotification(handler: (method: string, params: Params) => void): void {
    this.notificationHandler = handler;
  }
  onRequest(handler: (method: string, params: Params) => unknown): void {
    this.requestHandler = handler;
  }

  private write(message: RpcMessage): void {
    if (!this.child.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request<T = unknown>(method: string, params: Params, timeoutMs = 60_000): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex: ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Params): void {
    this.write({ method, ...(params !== undefined && { params }) });
  }

  private onLine(line: string): void {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const waiter = this.pending.get(message.id);
      if (waiter === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new RpcError(message.error.code ?? -1, message.error.message ?? "error"));
      else waiter.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method !== undefined) {
      try {
        this.write({ id: message.id, result: this.requestHandler(message.method, message.params ?? {}) });
      } catch (error) {
        this.write({ id: message.id, error: { code: -32601, message: String((error as Error).message ?? error) } });
      }
      return;
    }
    if (message.method !== undefined) this.notificationHandler(message.method, message.params ?? {});
  }

  private failAll(error: Error): void {
    this.closedError ??= error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}

/** Unattended answers to app-server requests: nobody is there to approve. */
function answer(method: string): unknown {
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
      return { contentItems: [{ type: "inputText", text: "This client provides no tools." }], success: false };
    case "applyPatchApproval":
    case "execCommandApproval":
      return { decision: "abort" };
    default:
      throw new Error(`unsupported request ${method}`);
  }
}

class CodexSession implements WorkerSession {
  ref = "";
  resumed = false;
  private turnId?: string;
  private turnDone?: { resolve: (t: TurnInfo) => void };
  private finalAnswer?: string;
  private lastMessage?: string;
  private lastError?: string;
  private usage?: { input: number; output: number };
  private readonly early: [string, Params][] = [];

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly rpc: JsonRpcLines,
    private readonly spec: OpenSpec,
  ) {
    rpc.onRequest((method) => answer(method));
    rpc.onNotification((method, params) => this.observe(method, params));
    child.stderr.on("data", (d: Buffer) => spec.onEvent({ type: "stderr", text: d.toString().slice(0, 500) }));
  }

  async start(): Promise<void> {
    await this.rpc.request("initialize", { clientInfo: { name: "tack-superagent", title: "Tack Superagent", version: "0.1.0" }, capabilities: { experimentalApi: false } });
    this.rpc.notify("initialized");
    const policy = {
      cwd: this.spec.cwd,
      approvalPolicy: "never",
      sandbox: this.spec.codex?.sandbox ?? "workspace-write",
      ...(this.spec.model !== undefined && { model: this.spec.model }),
      ...(this.spec.codex?.config !== undefined && { config: this.spec.codex.config }),
    };
    if (this.spec.resume !== undefined) {
      try {
        const resumed = await this.rpc.request<{ thread: { id: string } }>("thread/resume", { threadId: this.spec.resume, excludeTurns: true, ...policy });
        this.ref = resumed.thread.id;
        this.resumed = true;
        return;
      } catch {
        // The thread is gone (another machine, pruned history): start fresh.
      }
    }
    const started = await this.rpc.request<{ thread: { id: string } }>("thread/start", { ...policy, ephemeral: false });
    this.ref = started.thread.id;
  }

  async turn(text: string): Promise<TurnResult> {
    this.finalAnswer = undefined;
    this.lastMessage = undefined;
    this.lastError = undefined;
    this.turnId = undefined;
    const done = new Promise<TurnInfo>((resolve) => (this.turnDone = { resolve }));
    const aborted = new Promise<TurnInfo>((resolve) => {
      if (this.spec.signal.aborted) resolve({ status: "interrupted" });
      this.spec.signal.addEventListener("abort", () => {
        if (this.turnId !== undefined) this.rpc.request("turn/interrupt", { threadId: this.ref, turnId: this.turnId }, 5_000).catch(() => undefined);
        resolve({ status: "interrupted" });
      }, { once: true });
    });
    const exited = new Promise<TurnInfo>((resolve) => this.child.once("close", (code) => resolve({ status: "failed", error: { message: `codex app-server exited with ${code}` } })));
    try {
      const sandboxPolicy = this.spec.codex?.sandbox === "workspace-write" || this.spec.codex === undefined
        ? { sandboxPolicy: { type: "workspaceWrite", writableRoots: [this.spec.cwd], networkAccess: this.spec.codex?.networkAccess ?? false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } }
        : {};
      const started = await this.rpc.request<{ turn: { id: string } }>("turn/start", { threadId: this.ref, input: [{ type: "text", text, text_elements: [] }], ...sandboxPolicy });
      this.turnId = started.turn.id;
      for (const [method, params] of this.early.splice(0)) this.observe(method, params);
    } catch (error) {
      return { status: "failed", error: `turn/start: ${(error as Error).message}` };
    }
    const turn = await Promise.race([done, aborted, exited]);
    const status = turn.status === "completed" ? "completed" : turn.status === "interrupted" ? "interrupted" : "failed";
    const answerText = this.finalAnswer ?? this.lastMessage;
    const error = turn.error?.message ?? this.lastError;
    return { status, ...(answerText !== undefined && { answer: answerText }), ...(status !== "completed" && error !== undefined && { error }), ...(this.usage !== undefined && { usage: this.usage }) };
  }

  private observe(method: string, raw: Params): void {
    const params = raw as Notice;
    if (params.threadId !== undefined && params.threadId !== this.ref) return;
    const turnId: string | undefined = params.turnId ?? (method.startsWith("turn/") ? params.turn?.id : undefined);
    if (turnId !== undefined && this.turnDone !== undefined && this.turnId === undefined) {
      this.early.push([method, raw]);
      return;
    }
    if (turnId !== undefined && turnId !== this.turnId) return;
    switch (method) {
      case "item/completed": {
        const item = params.item ?? {};
        if (item.type === "agentMessage") {
          if (item.phase === "final_answer") this.finalAnswer = item.text;
          else this.lastMessage = item.text;
          this.spec.onEvent({ type: "message", text: String(item.text ?? "").slice(0, 500) });
        } else if (item.type === "commandExecution") {
          this.spec.onEvent({ type: "command", text: String(item.command ?? "") });
        } else if (item.type === "fileChange") {
          this.spec.onEvent({ type: "file", text: (item.changes ?? []).map((c) => c.path).join(", ") });
        }
        return;
      }
      case "error":
        if (!params.willRetry) this.lastError = params.error?.message ?? "error";
        return;
      case "thread/tokenUsage/updated": {
        const total = params.tokenUsage?.total;
        if (total) this.usage = { input: total.inputTokens ?? 0, output: total.outputTokens ?? 0 };
        this.spec.onEvent({ type: "usage" });
        return;
      }
      case "turn/completed":
        this.turnDone?.resolve(params.turn ?? { status: "completed" });
        return;
      default:
        // Any other notification (deltas, item/started) still proves the worker is alive.
        this.spec.onEvent({ type: "turn" });
    }
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const exited = new Promise((resolve) => this.child.once("close", resolve));
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 3_000);
    const hard = setTimeout(() => this.child.kill("SIGKILL"), 8_000);
    if (this.child.exitCode === null && this.child.signalCode === null) await exited;
    clearTimeout(timer);
    clearTimeout(hard);
  }
}

export class CodexDriver implements WorkerDriver {
  readonly name = "codex" as const;
  constructor(private readonly command: readonly string[]) {}

  async open(spec: OpenSpec): Promise<WorkerSession> {
    const [cmd, ...args] = this.command;
    if (cmd === undefined) throw new Error("codexCommand is empty");
    const child = spawn(cmd, args, { cwd: spec.cwd, env: workerEnv(spec.env), stdio: ["pipe", "pipe", "pipe"] });
    const session = new CodexSession(child, new JsonRpcLines(child), spec);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      await session.start();
    } catch (error) {
      child.kill("SIGKILL");
      throw new Error(`codex: cannot start app-server (${this.command.join(" ")}): ${(error as Error).message}`, { cause: error });
    }
    return session;
  }
}
