/**
 * One Codex run: spawn `codex app-server --stdio` through the shared
 * subprocess service, publish once the thread exists, settle the turn into a
 * subagent result, and tear the process down.
 *
 * A failure says what Codex said. A refused model, an expired login or a
 * sandbox denial reaches the caller as Codex's own message with its error
 * code and the model in use, not as a fixed category.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import {
  assertUsableCwd,
  settleRunResult,
  subprocessRunHandle,
  type ResolvedSubagentStartRequest,
  type SubagentResult,
  type SubagentRun,
} from "@deepseek-ai/dsh-subagent";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { SubprocessHandle, SubprocessSpawnSpec } from "@deepseek-ai/dsh-subprocess";
import type { AgentOrder } from "@tack/devkit";
import type { JsonValue, ThreadTokenUsage } from "@tack/harness/codex";
import { appServerArgv, CODEX_VERSION } from "./binary.js";
import { dropOptionalNulls, strictSchema } from "./strict-schema.js";
import { CodexAppServer, describeTurnError, errorMessage, isTransient, type Activity, type PermissionMode, type ThreadOptions, type TurnOutcome } from "./wire.js";

const require = createRequire(import.meta.url);
const ownManifest = JSON.parse(readFileSync(require.resolve("@tack/codex/package.json"), "utf8")) as { version: string };

export { appServerArgv, CODEX_VERSION } from "./binary.js";

/** Bytes of Codex's stderr kept for a startup failure. */
const STDERR_TAIL_BYTES = 2048;

export interface RunSpec extends ThreadOptions {
  env: Record<string, string>;
  disposeGraceMs: number;
  /** What whoever started the agent wants of it. */
  order?: AgentOrder;
  /** Told of a wish that could not be met. */
  onUnmet?(what: string): void;
  /** How often a turn that died on a rate limit, an overload or a lost connection is continued. */
  retries: number;
  /** Told before each such wait. */
  onRetry?(attempt: number, delayMs: number, reason: string): void;
  /** Told of every model request: whether it was served. */
  onRequest?(served: boolean): void;
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle;
  /** Told once per settled run: how it ended and what it used. */
  report(summary: {
    runId: string;
    task: readonly string[];
    stopReason: SubagentResult["stopReason"];
    model?: string;
    usage?: ThreadTokenUsage;
    diagnostic?: string;
    activity: readonly Activity[];
    /** Times the run waited out a transient service failure. */
    retries: number;
    /** Enabled hooks Codex skipped because they are not trusted. */
    untrustedHooks: readonly string[];
  }): void;
}

/** The task's text blocks; anything else is refused before a process starts. */
export function taskTexts(prompt: readonly ContentBlock[]): string[] {
  const texts = prompt.map((block) => {
    if (block.type !== "text") throw new Error("codex: the task must contain only text blocks");
    return block.text;
  });
  if (texts.every((text) => text.trim() === "")) throw new Error("codex: the task is empty");
  return texts;
}

/** Turn a finished turn into the subagent result (never throws for a failed turn). */
/** `schema`: the caller's output schema, whose optional properties lose the nulls strict form gave them. */
export function settleTurn(outcome: TurnOutcome, model: string | undefined, declined: readonly string[], wantsStructured: boolean, schema?: unknown): SubagentResult {
  const output: ContentBlock[] = outcome.answer === undefined ? [] : [{ type: "text", text: outcome.answer }];
  const declinedNote = declined.length === 0 ? "" : `\nDeclined without a human: ${declined.join("; ")}`;
  if (outcome.status !== "completed") {
    const limit = outcome.error?.codexErrorInfo === "contextWindowExceeded";
    const reason = outcome.error === undefined ? `turn ${outcome.status}` : describeTurnError(outcome.error, model);
    return { output, stopReason: limit ? "max-tokens" : "error", diagnostic: `Codex: ${reason}${declinedNote}` };
  }
  if (outcome.answer === undefined) {
    return { output, stopReason: "error", diagnostic: `Codex finished without an answer${model ? ` (model: ${model})` : ""}${declinedNote}` };
  }
  if (!wantsStructured) return declined.length === 0 ? { output, stopReason: "completed" } : { output, stopReason: "completed", diagnostic: declinedNote.trim() };
  try {
    const structured: unknown = JSON.parse(outcome.answer);
    if (structured === null || typeof structured !== "object" || Array.isArray(structured)) throw new Error("not a JSON object");
    return { output, structured: schema === undefined ? structured : (dropOptionalNulls(structured, schema) as typeof structured), stopReason: "completed" };
  } catch (error) {
    return { output, stopReason: "error", diagnostic: `Codex's answer is not the requested JSON object: ${errorMessage(error)}` };
  }
}

const RESUME_TEXT = "The connection to the model broke off (a rate limit, an overload or a dropped connection), not your work. Continue where you stopped: check what is already done before doing it again, then finish the task and answer in the form it asked for.";

/** Seconds before retry `n` (from 1): doubling from 15 s to 5 min, half of it random so many runs do not return together. */
export const retryDelayMs = (n: number, random: () => number = Math.random): number => Math.min(15_000 * 2 ** (n - 1), 300_000) * (0.5 + random() / 2);

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** Run the task; while the model service fails for a passing reason, wait and go on in the same thread, which still holds the work so far. */
export async function runPatiently(
  turn: (texts: readonly string[]) => Promise<TurnOutcome>,
  texts: readonly string[],
  options: { retries: number; signal: AbortSignal; onRetry(attempt: number, delayMs: number, error: NonNullable<TurnOutcome["error"]>): void; wait?: typeof pause },
): Promise<TurnOutcome> {
  let outcome = await turn(texts);
  for (let attempt = 1; attempt <= options.retries && outcome.status === "failed" && isTransient(outcome.error) && !options.signal.aborted; attempt += 1) {
    const delayMs = retryDelayMs(attempt);
    options.onRetry(attempt, delayMs, outcome.error!);
    await (options.wait ?? pause)(delayMs, options.signal);
    if (options.signal.aborted) break;
    outcome = await turn([RESUME_TEXT]);
  }
  return outcome;
}

/** The efforts each model offers, as Codex said when first asked. */
const offered = new Map<string, readonly string[] | undefined>();

/** The effort the run thinks with: the one ordered where the model offers it, else the configured one. */
async function effortOf(server: CodexAppServer, { effort, order, onUnmet }: RunSpec, signal: AbortSignal): Promise<RunSpec["effort"]> {
  const { model } = server;
  if (order?.effort === undefined) return effort;
  if (model !== undefined && !offered.has(model)) {
    offered.set(model, await server.effortsOf(model, signal).catch(() => undefined));
    if (offered.get(model)?.includes(order.effort) === false) onUnmet?.(`${model} does not offer the effort "${order.effort}"; it thinks as configured`);
  }
  return model !== undefined && offered.get(model)?.includes(order.effort) === false ? effort : order.effort;
}

/** Open the run's thread: the one it is to go on in, else a new one. Returns what to say there. */
async function openThread(server: CodexAppServer, spec: RunSpec, texts: string[], signal: AbortSignal): Promise<string[]> {
  const resume = spec.order?.resume;
  if (resume !== undefined) {
    try {
      await server.resumeThread(resume.conversation, spec);
      return [resume.say];
    } catch (error) {
      signal.throwIfAborted();
      spec.onUnmet?.(`the conversation that was cut off (${resume.conversation}) does not open: ${errorMessage(error)}; a new agent takes over`);
    }
  }
  await server.startThread(spec, signal);
  return texts;
}

/** Start one run; resolves once Codex has a thread, rejects with Codex's reason otherwise. */
export async function startCodexRun(request: ResolvedSubagentStartRequest, spec: RunSpec): Promise<SubagentRun> {
  // Both the subprocess and thread/start or thread/resume must select this
  // turn's workspace. The next call starts again with the session cwd.
  if (spec.order?.cwd !== undefined) spec = { ...spec, cwd: assertUsableCwd("codex", "ordered cwd", spec.order.cwd) };
  const texts = taskTexts(request.prompt);
  request.signal.throwIfAborted();
  const child = spec.spawn({
    argv: appServerArgv(),
    cwd: spec.cwd,
    stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    graceMs: spec.disposeGraceMs,
    env: spec.env,
  });
  const { stdout, stdin } = child;
  if (stdout == null || stdin == null) {
    child.terminate();
    throw new Error("codex: app-server started without stdio pipes");
  }
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_BYTES);
  });
  child.stderr?.on("error", () => {});
  const runId = brandString<SessionId>(randomUUID());
  const server = new CodexAppServer(stdout, stdin, runId, spec.onRequest, spec.order?.heard);
  const exited = child.done.then((outcome) => {
    throw new Error(`codex: app-server exited (code ${outcome.exitCode ?? "none"}, signal ${outcome.signal ?? "none"})`);
  });
  exited.catch(() => {});
  const teardown = async (): Promise<void> => {
    server.close();
    try {
      child.stdin?.end();
    } catch {
      // The pipe may already be closed by the child.
    }
    child.terminate();
    await child.waitForExit();
    await child.done.catch(() => {});
  };

  let said: string[];
  let effort: RunSpec["effort"];
  try {
    await Promise.race([server.initialize(ownManifest.version, request.signal), exited]);
    said = await Promise.race([openThread(server, spec, texts, request.signal), exited]);
    effort = await Promise.race([effortOf(server, spec, request.signal), exited]);
  } catch (error) {
    await teardown().catch(() => {});
    request.signal.throwIfAborted();
    const tail = stderr.trim();
    throw new Error(`codex ${CODEX_VERSION} could not start a thread: ${errorMessage(error)}${tail ? `\n${tail}` : ""}`, { cause: error });
  }

  if (server.thread !== undefined && !spec.ephemeral) spec.order?.started?.(server.thread);

  // Listing hooks is diagnosis only: a Codex without the method still runs.
  const untrustedHooks = await server.untrustedHooks(request.signal).catch(() => [] as string[]);

  const cancel = new AbortController();
  const requestCancel = (): void => {
    if (cancel.signal.aborted) return;
    cancel.abort(new Error("codex: run cancelled"));
  };
  const onAbort = (): void => requestCancel();
  request.signal.addEventListener("abort", onAbort, { once: true });
  const wantsStructured = request.outputSchema !== undefined;
  let usage: ThreadTokenUsage | undefined;
  /** The totals of the conversation before this run. */
  let before: ThreadTokenUsage["total"] | undefined;
  let retries = 0;
  let diagnostic: string | undefined;

  const result = settleRunResult({
    attempt: async () => {
      try {
        const outcome = await Promise.race([
          runPatiently(
            async (turn) => {
              const outcome = await server.runTurn(
                turn,
                {
                  ...(effort !== undefined && { effort }),
                  ...(wantsStructured && { outputSchema: strictSchema(request.outputSchema) as unknown as JsonValue }),
                },
                cancel.signal,
              );
              before ??= outcome.before;
              return outcome;
            },
            said,
            {
              retries: spec.retries,
              signal: cancel.signal,
              onRetry: (attempt, delayMs, error) => {
                retries = attempt;
                spec.onRetry?.(attempt, delayMs, describeTurnError(error, server.model));
              },
            },
          ),
          exited,
        ]);
        usage = outcome.usage;
        const settled = settleTurn(outcome, server.model, server.declinedRequests(), wantsStructured, request.outputSchema);
        diagnostic = settled.diagnostic;
        return settled;
      } catch (error) {
        diagnostic = `Codex: ${errorMessage(error)}${stderr.trim() ? `\n${stderr.trim()}` : ""}`;
        throw error;
      }
    },
    collectOutput: () => server.answerSoFar(),
    collectDiagnostic: () => diagnostic,
    cancelled: () => cancel.signal.aborted,
    signal: request.signal,
    onAbort,
  }).then((settled) => {
    // A conversation that was cut off counts from its start, for what it used until then was counted nowhere; one that ended a step counts from here.
    if (usage !== undefined) {
      const { total } = usage;
      const base = spec.order?.resume?.counted ? before : undefined;
      spec.order?.spent?.({
        input: total.inputTokens - (base?.inputTokens ?? 0),
        cached: total.cachedInputTokens - (base?.cachedInputTokens ?? 0),
        output: total.outputTokens - (base?.outputTokens ?? 0),
      });
    }
    spec.order?.profiled?.(server.meter.profile());
    spec.report({
      runId,
      task: texts,
      activity: server.activityLog(),
      retries,
      untrustedHooks,
      stopReason: settled.stopReason,
      ...(server.model !== undefined && { model: server.model }),
      ...(usage !== undefined && { usage }),
      ...(settled.diagnostic !== undefined && { diagnostic: settled.diagnostic }),
    });
    return settled;
  });

  return subprocessRunHandle({ id: runId, result, signal: request.signal, onAbort, requestCancel, teardown });
}
