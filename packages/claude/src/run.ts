/**
 * One Claude Code run: one query of the Claude Agent SDK, whose CLI is a child
 * of the shared subprocess service, told to whoever started it while it works,
 * and settled into a subagent result. A failure says what Claude Code said.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { type Options, query, type SDKMessage, type SpawnedProcess, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { type ResolvedSubagentStartRequest, settleRunResult, type SubagentResult, type SubagentRun, subprocessRunHandle } from "@deepseek-ai/dsh-subagent";
import { scrubbedParentEnv, type SubprocessHandle, type SubprocessSpawnSpec } from "@deepseek-ai/dsh-subprocess";
import type { AgentOrder } from "@tack/devkit";
import { claudeAccess, claudeConfigDir, hasClaudeSession, isQuotaTurn, type Turn, turnOf } from "@tack/harness";

export interface RunSpec {
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode: "dontAsk" | "acceptEdits" | "auto" | "plan";
  env: Record<string, string>;
  disposeGraceMs: number;
  /** What whoever started the agent wants of it. */
  order?: AgentOrder;
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle;
  warn(message: string): void;
  /** Tests answer in the place of the SDK. */
  ask?: typeof query;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The task's text blocks as one text; anything else is refused before a process starts. */
function taskText(prompt: readonly ContentBlock[]): string {
  const text = prompt
    .map((block) => {
      if (block.type !== "text") throw new Error("claude-code: the task must contain only text blocks");
      return block.text;
    })
    .join("\n\n");
  if (text.trim() === "") throw new Error("claude-code: the task is empty");
  return text;
}

/** The child as the SDK wants to see it; the subprocess service owns it and all that it starts. */
function processOf(child: SubprocessHandle): SpawnedProcess {
  const events = new EventEmitter();
  let exit: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
  let killed = false;
  events.on("error", () => undefined);
  child.done.then(
    (outcome) => {
      exit = outcome;
      events.emit("exit", outcome.exitCode, outcome.signal);
    },
    (error: unknown) => events.emit("error", error),
  );
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exit?.exitCode ?? null;
    },
    get signalCode() {
      return exit?.signal ?? null;
    },
    kill: () => {
      if (killed || exit !== undefined) return false;
      killed = true;
      child.terminate();
      return true;
    },
    on: (event: string, listener: (...args: never[]) => void) => void events.on(event, listener as never),
    once: (event: string, listener: (...args: never[]) => void) => void events.once(event, listener as never),
    off: (event: string, listener: (...args: never[]) => void) => void events.off(event, listener as never),
  } as SpawnedProcess;
}

/** Tells `heard` what the agent itself says and does; its own subagents are only a sign of life. */
function teller(heard: NonNullable<AgentOrder["heard"]>): (message: SDKMessage) => void {
  const open = new Map<string, string>();
  return (message) => {
    if ((message.type !== "assistant" && message.type !== "user") || message.parent_tool_use_id !== null || typeof message.message.content === "string") return heard({ type: "alive" });
    for (const block of message.message.content) {
      if (block.type === "text" && message.type === "assistant" && block.text.trim() !== "") heard({ type: "message", text: block.text });
      if (block.type === "tool_use") {
        const text = (block.input as { command?: string }).command ?? block.name;
        open.set(block.id, text);
        heard({ type: "command_start", text });
      }
      if (block.type === "tool_result" && open.has(block.tool_use_id)) {
        heard({ type: "command", text: open.get(block.tool_use_id)! });
        open.delete(block.tool_use_id);
      }
    }
  };
}

/** What a finished turn means to whoever started the agent. */
export function settle(turn: Turn, structured: unknown, wanted: boolean): SubagentResult {
  const output: ContentBlock[] = turn.answer ? [{ type: "text", text: turn.answer }] : [];
  if (turn.status !== "completed") {
    // `usage limit reached`: no agent can go on, so whoever reads it stops them all (@tack/devkit, errors.ts).
    const spent = isQuotaTurn(turn) ? "usage limit reached: " : "";
    return { output, stopReason: "error", diagnostic: `Claude Code: ${spent}${turn.error ?? turn.status}${turn.errorCode ? ` (${turn.errorCode})` : ""}` };
  }
  if (!wanted) return output.length > 0 ? { output, stopReason: "completed" } : { output, stopReason: "error", diagnostic: "Claude Code finished without an answer" };
  if (structured === null || typeof structured !== "object") return { output, stopReason: "error", diagnostic: "Claude Code did not give its answer in the requested form" };
  return { output, structured: structured as NonNullable<SubagentResult["structured"]>, stopReason: "completed" };
}

export async function startClaudeRun(request: ResolvedSubagentStartRequest, spec: RunSpec): Promise<SubagentRun> {
  const { order, cwd } = spec;
  let prompt = taskText(request.prompt);
  const env: Record<string, string> = { ...scrubbedParentEnv(), ...spec.env };
  let resume: string | undefined;
  if (order?.resume !== undefined) {
    if (await hasClaudeSession(claudeConfigDir(env), order.resume.conversation)) {
      resume = order.resume.conversation;
      prompt = order.resume.say;
    } else spec.warn(`the conversation that was cut off (${order.resume.conversation}) is gone; a new agent takes over`);
  }
  request.signal.throwIfAborted();

  const cancel = new AbortController();
  const requestCancel = (): void => cancel.abort(new Error("claude-code: run cancelled"));
  const onAbort = (): void => requestCancel();
  let child: SubprocessHandle | undefined;
  const denied = (): Promise<{ behavior: "deny"; message: string }> => Promise.resolve({ behavior: "deny", message: "Nobody can approve this here. Do it another way, or say in your answer what was refused." });
  const options: Options = {
    abortController: cancel,
    cwd,
    env,
    ...(spec.model !== undefined && { model: spec.model }),
    ...(spec.effort !== undefined && { effort: spec.effort as NonNullable<Options["effort"]> }),
    ...(resume !== undefined && { resume }),
    // One that may have to be gone on with later is kept by Claude Code.
    persistSession: order?.started !== undefined || resume !== undefined,
    ...(request.outputSchema !== undefined && { outputFormat: { type: "json_schema", schema: { ...request.outputSchema } } }),
    ...(order?.readOnly === true ? claudeAccess("read-only", cwd, "mcp__") : { permissionMode: spec.permissionMode, canUseTool: denied, disallowedTools: ["AskUserQuestion"] }),
    spawnClaudeCodeProcess: ({ command, args, cwd: where, env: its, signal }: SpawnOptions) => {
      // What the SDK took out of the environment must not come back from the service's own.
      const gone = Object.fromEntries(Object.keys(scrubbedParentEnv()).flatMap((key) => (key in its ? [] : [[key, undefined]])));
      child = spec.spawn({ argv: [command, ...args], cwd: where ?? cwd, stdio: { stdin: "pipe", stdout: "pipe", stderr: "inherit" }, graceMs: spec.disposeGraceMs, signal, env: { ...its, ...gone } });
      return processOf(child);
    },
  };
  const stream = (spec.ask ?? query)({ prompt, options });
  request.signal.addEventListener("abort", onAbort, { once: true });

  let diagnostic: string | undefined;
  const tell = order?.heard && teller(order.heard);
  const result = settleRunResult({
    attempt: async () => {
      try {
        let turn: Turn | undefined;
        let structured: unknown;
        let messageError: string | undefined;
        for await (const message of stream) {
          tell?.(message);
          if (message.type === "system" && message.subtype === "init") order?.started?.(message.session_id);
          if (message.type === "assistant" && message.parent_tool_use_id === null) messageError = message.error;
          if (message.type !== "result") continue;
          turn = turnOf(message, { stopped: cancel.signal.aborted, ...(messageError !== undefined && { messageError }) });
          structured = message.subtype === "success" ? message.structured_output : undefined;
        }
        if (turn === undefined) throw new Error("it ended without a result");
        const { inputTokens = 0, cachedInputTokens = 0, outputTokens = 0 } = turn.usage ?? {};
        order?.spent?.({ input: inputTokens, cached: cachedInputTokens, output: outputTokens });
        const settled = settle(turn, structured, request.outputSchema !== undefined);
        diagnostic = settled.diagnostic;
        return settled;
      } catch (error) {
        diagnostic = `Claude Code: ${errorMessage(error)}`;
        throw error;
      }
    },
    collectOutput: () => [],
    collectDiagnostic: () => diagnostic,
    cancelled: () => cancel.signal.aborted,
    onError: (error) => spec.warn(error.message),
    signal: request.signal,
    onAbort,
  });

  return subprocessRunHandle({
    id: brandString<SessionId>(randomUUID()),
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: async () => {
      stream.close();
      child?.terminate();
      await child?.waitForExit();
      await child?.done.catch(() => undefined);
    },
  });
}
