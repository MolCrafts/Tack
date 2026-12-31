/**
 * What a `@tack/codex` run needs of its app-server connection: permission
 * modes, which failures pass by themselves, the thread the run asked for, and
 * the log of what Codex did. The connection itself (framing, turns, unattended
 * answers) is the one Tack shares, `@tack/harness/codex`.
 */
import type { Readable, Writable } from "node:stream";
import { type AgentOrder, commandOf, report } from "@tack/devkit";
import { CodexConnection, turnErrorCode, type HooksListParams, type HooksListResponse, type JsonValue, type ThreadItem, type ThreadStartParams, type TurnError, type TurnOutcome, type TurnStartParams } from "@tack/harness/codex";

import { Meter } from "./meter.js";

export type { TurnOutcome } from "@tack/harness/codex";

/** Unattended permission modes, each a fixed set of `thread/start` fields. */
export const PERMISSION_MODES = {
  /** Codex never asks; its configured sandbox applies (read-only unless configured otherwise). */
  never: { approvalPolicy: "never" },
  /** Writes inside the working directory; escalations go to Codex's own auto-reviewer. */
  "approve-for-me": { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" },
  /** No sandbox, no approvals. */
  "dangerously-bypass-approvals-and-sandbox": { approvalPolicy: "never", sandbox: "danger-full-access" },
} as const satisfies Record<string, Pick<ThreadStartParams, "approvalPolicy" | "approvalsReviewer" | "sandbox">>;

export type PermissionMode = keyof typeof PERMISSION_MODES;

/** An agent that may only read: Codex's own sandbox holds it to that, and nobody lets it out. */
const READ_ONLY = { approvalPolicy: "never", sandbox: "read-only" } as const satisfies Pick<ThreadStartParams, "approvalPolicy" | "sandbox">;

/** What the thread runs with: Codex settings fill whatever is omitted. */
export interface ThreadOptions {
  cwd: string;
  /** An ephemeral thread is not persisted by Codex; a persisted one lands in Codex's session store. */
  ephemeral: boolean;
  model?: string;
  effort?: TurnStartParams["effort"];
  permissionMode: PermissionMode;
  /** Reads only, whatever `permissionMode` says. */
  readOnly?: boolean;
  /** Who the agent is, before every task (Codex's developer instructions). */
  instructions?: string;
}

const settingsOf = ({ cwd, model, permissionMode, readOnly, instructions }: ThreadOptions) => ({
  cwd,
  ...(model !== undefined && { model }),
  ...(instructions !== undefined && { developerInstructions: instructions }),
  ...(readOnly === true ? READ_ONLY : PERMISSION_MODES[permissionMode]),
});

/** One thing Codex did in the workspace, for the run's activity log. */
export type Activity =
  | { kind: "command"; command: string; cwd: string; status: string; exitCode: number | null }
  | { kind: "file"; path: string; change: string; status: string };

/** A turn-level error message, its Codex error code, and the model, in one line. */
export function describeTurnError(error: TurnError, model: string | undefined): string {
  const code = turnErrorCode(error);
  const facts = [code && `code: ${code}`, model && `model: ${model}`].filter(Boolean).join("; ");
  const details = error.additionalDetails ? ` — ${error.additionalDetails}` : "";
  return `${error.message}${details}${facts ? ` (${facts})` : ""}`;
}

const TRANSIENT_CODES = new Set(["rateLimitExceeded", "serverOverloaded", "internalServerError"]);
const CONNECTION_CODES = new Set(["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"]);
const TRANSIENT_TEXT = /\b(429|502|503|504)\b|rate limit|too many requests|overloaded|at capacity|available concurrency|stream disconnected/i;

/** The model service refused or dropped the turn for a reason that passes: too many requests, overload, a lost connection. A spent quota does not pass. */
export function isTransient(error: TurnError | undefined): boolean {
  const info = error?.codexErrorInfo;
  if (error === undefined) return false;
  if (typeof info === "string" && info !== "other") return TRANSIENT_CODES.has(info);
  if (typeof info === "object" && info !== null) {
    const [code, detail] = Object.entries(info)[0] ?? [];
    if (code === undefined || !CONNECTION_CODES.has(code)) return false;
    const status = (detail as { httpStatusCode?: number | null } | null)?.httpStatusCode ?? null;
    return status === null || status === 408 || status === 429 || status >= 500;
  }
  return TRANSIENT_TEXT.test(`${error.message} ${error.additionalDetails ?? ""}`);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class CodexAppServer {
  private readonly connection: CodexConnection;
  private readonly declined: string[] = [];
  private readonly activity: Activity[] = [];
  /** Where the time and the tokens go. */
  readonly meter = new Meter();
  private threadId?: string;
  /** The model Codex actually runs, from `thread/start`. */
  model?: string;

  /** `agent`: the run's id, under which what it does is reported as it happens. */
  constructor(
    stdout: Readable,
    stdin: Writable,
    private readonly agent?: string,
    /** Told of every model request: whether it was served, or failed and is perhaps tried again. */
    requested?: (served: boolean) => void,
    /** Told that the agent is at work. */
    heard?: AgentOrder["heard"],
  ) {
    this.connection = new CodexConnection(stdout, stdin, {
      activity: (method) => {
        if (method === "thread/tokenUsage/updated") requested?.(true);
        else if (method === "error") {
          requested?.(false);
          this.meter.lost();
        }
        heard?.({ type: "alive" });
      },
      usage: (usage) => this.meter.usage(usage),
      declined: (what) => void this.declined.push(what),
      item: (event, item) => {
        this.meter.item(event, item);
        this.reportItem(item, event === "completed");
        if (event === "started" && item.type === "commandExecution") {
          heard?.({ type: "command_start", text: item.command });
          return;
        }
        if (event !== "completed") return;
        this.recordItem(item);
        if (item.type === "commandExecution") heard?.({ type: "command", text: item.command });
        else if (item.type === "agentMessage") heard?.({ type: "message", text: item.text.slice(0, 500) });
      },
    });
  }

  /** The `initialize` / `initialized` handshake. */
  initialize(version: string, signal: AbortSignal): Promise<void> {
    return this.connection.initialize({ version }, signal);
  }

  /** The models this Codex login is offered (`model/list`), with the default marked. */
  async listModels(signal: AbortSignal): Promise<{ id: string; isDefault: boolean }[]> {
    const response = await this.connection.request<{ data?: { id?: string; model?: string; isDefault?: boolean; hidden?: boolean }[] }>("model/list", {}, { signal });
    return (response.data ?? []).flatMap((entry) => {
      const id = entry.id ?? entry.model;
      return id === undefined || entry.hidden === true ? [] : [{ id, isDefault: entry.isDefault === true }];
    });
  }

  /** How hard `model` can think, as Codex lists it; undefined when it does not say. */
  async effortsOf(model: string, signal: AbortSignal): Promise<readonly string[] | undefined> {
    const response = await this.connection.request<{ data?: { id?: string; model?: string; supportedReasoningEfforts?: { reasoningEffort: string }[] }[] }>("model/list", { includeHidden: true }, { signal });
    return response.data?.find((entry) => entry.id === model || entry.model === model)?.supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort);
  }

  /** Go on in a thread that Codex kept from an earlier run. */
  async resumeThread(threadId: string, options: ThreadOptions): Promise<void> {
    const { thread, model } = await this.connection.resumeThread({ threadId, ...settingsOf(options) });
    this.threadId = thread.id;
    this.model = model;
  }

  /** The thread the run is in, once it has one. */
  get thread(): string | undefined {
    return this.threadId;
  }

  /** Create the run's thread. */
  async startThread(options: ThreadOptions, signal: AbortSignal): Promise<void> {
    const params: ThreadStartParams = { ephemeral: options.ephemeral, ...settingsOf(options) };
    const { thread, model } = await this.connection.startThread(params, signal);
    if (thread.ephemeral !== options.ephemeral) {
      throw new Error(`codex: app-server created a ${thread.ephemeral ? "ephemeral" : "persisted"} thread; asked for the other`);
    }
    this.threadId = thread.id;
    this.model = model;
  }

  /**
   * Enabled hooks this thread will skip because no person has trusted them.
   * Codex never asks for trust in an unattended run, so a guard hook that is
   * not trusted is skipped without a word; this makes that visible.
   */
  async untrustedHooks(signal: AbortSignal): Promise<string[]> {
    const params: HooksListParams = { threadId: this.threadId };
    const response = await this.connection.request<HooksListResponse>("hooks/list", params, { signal });
    return response.data.flatMap((entry) =>
      entry.hooks.filter((hook) => hook.enabled && (hook.trustStatus === "untrusted" || hook.trustStatus === "modified")).map((hook) => `${hook.key} (${hook.trustStatus})`),
    );
  }

  /** Submit the task and wait for this turn's end; an abort interrupts the turn and rejects. */
  runTurn(texts: readonly string[], options: { effort?: TurnStartParams["effort"]; outputSchema?: JsonValue }, signal: AbortSignal): Promise<TurnOutcome> {
    return this.connection.runTurn(texts, options, signal);
  }

  /** The best answer observed so far, as content (for a cancelled or failed run). */
  answerSoFar(): { type: "text"; text: string }[] {
    const { answer } = this.connection.progress();
    return answer === undefined ? [] : [{ type: "text", text: answer }];
  }

  /** Commands Codex ran and files it changed, in order. */
  activityLog(): readonly Activity[] {
    return this.activity;
  }

  /** Requests Codex made that this unattended run declined, for the diagnostic. */
  declinedRequests(): readonly string[] {
    return this.declined;
  }

  close(): void {
    this.connection.close();
  }

  private reportItem(item: ThreadItem, over: boolean): void {
    const { agent } = this;
    if (agent === undefined) return;
    const said = { id: `${agent}/${item.id}`, agent };
    const ended = (ok: boolean, ms?: number | null) => (over ? { outcome: ok ? ("ok" as const) : ("failed" as const), ...(ms != null && { ms }) } : {});
    if (item.type === "commandExecution") report({ ...said, ...commandOf(item.command), ...ended(item.exitCode === 0, item.durationMs) });
    else if (item.type === "mcpToolCall") report({ ...said, kind: "tool", plugin: item.server, name: item.tool, ...ended(item.error === null, item.durationMs) });
    else if (item.type === "fileChange" && over) {
      item.changes.forEach((change, n) => report({ ...said, id: `${said.id}/${n}`, kind: "file", name: change.kind.type, ...ended(item.status === "completed") }));
    }
  }

  private recordItem(item: ThreadItem): void {
    if (item.type === "commandExecution") {
      this.activity.push({ kind: "command", command: item.command, cwd: String(item.cwd), status: item.status, exitCode: item.exitCode });
    } else if (item.type === "fileChange") {
      for (const change of item.changes) this.activity.push({ kind: "file", path: change.path, change: change.kind.type, status: item.status });
    }
  }
}
