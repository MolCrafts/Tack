/**
 * The main harness as an LLM adapter (the seam wise-runtime uses too): DSH's
 * agent loop asks the route `codex` or `claude-code` for one step, and the
 * step runs one native turn of a Codex or Claude Code session bound to the DSH
 * session. The engine's own tools run inside the turn and are shown as
 * reasoning; its final message is the step's text; the step never returns
 * tool calls, so DSH ends the turn there. DSH's own tools reach the engine
 * over the session's MCP bridge (./tools.ts).
 */
import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type StreamChunk } from "@deepseek-ai/dsh-llm";
import type { HarnessEvent, Session, SessionSpec, Turn } from "@tack/harness";
import { HarnessSessions, type Engine } from "./sessions.js";

export const ROUTES: Record<Engine, string> = { codex: "Codex", "claude-code": "Claude Code" };

/** The id a route uses for "the engine's own default model". */
export const DEFAULT_MODEL = "default";

/** What the adapter needs from its plugin. */
export interface AdapterDeps {
  sessions: HarnessSessions;
  /** Models the engine offers (Codex: its login's `model/list`). */
  models(engine: Engine): Promise<readonly { id: string; name?: string }[]>;
}

/** The user's text since the agent last answered (what this step must send). */
export function pendingInput(messages: GenerateOptions["messages"]): string {
  let start = messages.length;
  while (start > 0 && messages[start - 1]!.role !== "assistant") start -= 1;
  return messages
    .slice(start)
    .filter((message) => message.role === "user")
    .map((message) => textOf(message.content))
    .filter((text) => text !== "")
    .join("\n\n");
}

/** Earlier conversation, for an engine that joins mid-conversation (a switched session). */
export function transcript(messages: GenerateOptions["messages"]): string {
  let end = messages.length;
  while (end > 0 && messages[end - 1]!.role !== "assistant") end -= 1;
  const lines = messages.slice(0, end).flatMap((message) => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    const text = textOf(message.content);
    return text === "" ? [] : [`${message.role === "user" ? "User" : "Assistant"}: ${text}`];
  });
  return lines.join("\n\n");
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content
    .map((block: { type?: string; text?: string }) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter((text) => text !== "")
    .join("\n");
}

/** The system prompt DSH assembled (a one-shot `system`, else the leading system message). */
function systemOf(options: GenerateOptions): string {
  if (options.system !== undefined) return options.system;
  const first = options.messages[0] as { role: string; content?: unknown } | undefined;
  return first?.role === "system" ? textOf(first.content) : "";
}

/** One line for a native tool call in the reasoning stream. */
export function activityLine(event: Extract<HarnessEvent, { type: "tool.before" }>): string {
  const args = event.arguments;
  let detail = "";
  if (typeof args === "string") detail = args;
  else if (args !== null && typeof args === "object") {
    const record = args as Record<string, unknown>;
    const pick = record.command ?? record.cmd ?? record.file_path ?? record.path ?? record.pattern ?? record.url ?? record.query;
    detail = typeof pick === "string" ? pick : Array.isArray(pick) ? pick.join(" ") : JSON.stringify(args);
  }
  const short = detail.length > 200 ? `${detail.slice(0, 200)}…` : detail;
  return `▸ ${event.tool}${short === "" ? "" : `: ${short}`}\n`;
}

export class MainAdapter extends LlmAdapter {
  constructor(private readonly deps: AdapterDeps) {
    super();
  }

  override providerInfo(provider: string) {
    return { id: provider, name: ROUTES[provider as Engine] ?? provider };
  }

  /** A native turn has side effects: never retried by the router. */
  override providerRetryPolicy() {
    return { mode: "normal" as const, maxRetries: 0, retryableCodes: [], initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 };
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const engine = provider as Engine;
    const listed = await this.deps.models(engine).catch(() => []);
    const head: LlmModelInfo = { provider, id: DEFAULT_MODEL, name: `${ROUTES[engine] ?? provider} default` };
    return [head, ...listed.filter((model) => model.id !== DEFAULT_MODEL).map((model) => ({ provider, id: model.id, name: model.name ?? model.id }))];
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const engine = options.provider as Engine;
    if (!(engine in ROUTES)) throw new Error(`tack-main: unknown route ${options.provider}`);
    if (options.purpose !== undefined) {
      // Titles and compaction are not conversation turns; the engine keeps its own context.
      yield { type: "finish", reason: { kind: "error", failure: { message: `${ROUTES[engine]} does not serve ${options.purpose} requests`, code: "AUXILIARY_UNSUPPORTED" } } } as StreamChunk;
      return;
    }
    const model = options.model === DEFAULT_MODEL ? undefined : options.model;
    const effort = options.reasoningEffort;
    const input = pendingInput(options.messages);
    const bound = await this.deps.sessions.bind({
      dshSessionId: options.sessionId === undefined ? undefined : String(options.sessionId),
      engine,
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort: String(effort) }),
      instructions: systemOf(options),
    });
    const earlier = bound.fresh ? transcript(options.messages) : "";
    const message = earlier === "" ? input || "Continue." : `Conversation so far (you are joining it now):\n\n${earlier}\n\n---\n\n${input || "Continue."}`;
    try {
      yield* runTurn(bound.session, message, options.signal);
    } finally {
      if (bound.ephemeral) await this.deps.sessions.release(bound);
    }
  }
}

/** Drive one native turn and translate its events into stream chunks. */
export async function* runTurn(session: Session, message: string, signal?: AbortSignal): AsyncGenerator<StreamChunk> {
  const queue: (HarnessEvent | { type: "settled"; turn?: Turn; error?: unknown })[] = [];
  let wake: (() => void) | undefined;
  const push = (item: (typeof queue)[number]): void => {
    queue.push(item);
    wake?.();
  };
  const off = session.on(push);
  const onAbort = (): void => void session.interrupt().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  session.send(message).then(
    (turn) => push({ type: "settled", turn }),
    (error: unknown) => push({ type: "settled", error }),
  );

  let reasoningOpen = false;
  let reasoningText = "";
  let pending: string | undefined;
  const reasoning = function* (text: string): Generator<StreamChunk> {
    if (!reasoningOpen) {
      reasoningOpen = true;
      yield { type: "block-start", index: 0, blockType: "reasoning" } as StreamChunk;
    }
    reasoningText += text;
    yield { type: "reasoning-delta", index: 0, text } as StreamChunk;
  };
  try {
    for (;;) {
      while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      wake = undefined;
      const event = queue.shift()!;
      if (event.type === "message") {
        if (pending !== undefined) yield* reasoning(`${pending}\n\n`);
        pending = event.text;
        continue;
      }
      if (event.type === "tool.before") {
        if (pending !== undefined) yield* reasoning(`${pending}\n\n`);
        pending = undefined;
        yield* reasoning(activityLine(event));
        continue;
      }
      if (event.type === "subagent.start") {
        yield* reasoning(`▸ subagent${event.role ? ` ${event.role}` : ""} started\n`);
        continue;
      }
      if (event.type !== "settled") continue;
      if (reasoningOpen) yield { type: "block-end", index: 0, block: { type: "reasoning", text: reasoningText } } as StreamChunk;
      const turn = event.turn;
      if (event.error !== undefined || turn === undefined) {
        const text = event.error instanceof Error ? event.error.message : String(event.error ?? "the turn ended without a result");
        yield { type: "finish", reason: { kind: signal?.aborted ? "aborted" : "error", failure: { message: text, code: signal?.aborted ? "ABORTED" : "HARNESS_FAILED" } } } as StreamChunk;
        return;
      }
      const answer = turn.answer ?? pending ?? "";
      if (answer !== "") {
        const index = reasoningOpen ? 1 : 0;
        yield { type: "block-start", index, blockType: "text" } as StreamChunk;
        yield { type: "text-delta", index, text: answer } as StreamChunk;
        yield { type: "block-end", index, block: { type: "text", text: answer } } as StreamChunk;
      }
      if (turn.usage !== undefined) {
        const cached = turn.usage.cachedInputTokens ?? 0;
        yield { type: "usage", usage: { inputTokens: Math.max(0, (turn.usage.inputTokens ?? 0) - cached), outputTokens: turn.usage.outputTokens ?? 0, ...(cached > 0 && { cacheReadTokens: cached }) } } as StreamChunk;
      }
      if (turn.status === "completed") yield { type: "finish", reason: { kind: "stop" } } as StreamChunk;
      else if (turn.status === "interrupted" || signal?.aborted) yield { type: "finish", reason: { kind: "aborted", failure: { message: "interrupted", code: "ABORTED" } } } as StreamChunk;
      else yield { type: "finish", reason: { kind: "error", failure: { message: turn.error ?? "the turn failed", code: "HARNESS_FAILED" } } } as StreamChunk;
      return;
    }
  } finally {
    off();
    signal?.removeEventListener("abort", onAbort);
  }
}
