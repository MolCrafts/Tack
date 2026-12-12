/**
 * `tack check` for Claude Code: one query through the SDK's own pinned
 * Claude Code, the way DSH's `claude-code` subagent provider runs it — native
 * user and project settings in force, credential-shaped variables removed
 * from the inherited environment before the row's `env` overlay — asking for
 * a fixed reply with no tools.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";

export const CLAUDE_CHECK_PROMPT = "Reply with exactly: OK";

export interface ClaudeCheckOptions {
  /** The model to try; omitted, Claude Code's own settings choose it. */
  model?: string;
  /** The row's `env` overlay. */
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

export interface ClaudeCheck {
  version?: string;
  /** The model(s) the answer was billed to. */
  model?: string;
  ok: boolean;
  answer?: string;
  error?: string;
  ms: number;
}

const CREDENTIAL = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;

/** The inherited environment without credential-shaped variables, then the overlay. */
export function childEnv(base: NodeJS.ProcessEnv, overlay: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) if (value !== undefined && !CREDENTIAL.test(name)) env[name] = value;
  return { ...env, ...overlay };
}

export async function checkClaudeCode(options: ClaudeCheckOptions = {}): Promise<ClaudeCheck> {
  const started = Date.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 120_000);
  const result: ClaudeCheck = { ok: false, ms: 0 };
  try {
    const stream = query({
      prompt: CLAUDE_CHECK_PROMPT,
      options: {
        cwd: options.cwd ?? tmpdir(),
        env: childEnv(process.env, options.env),
        abortController: abort,
        maxTurns: 1,
        tools: [],
        permissionMode: "default",
        ...(options.model !== undefined && { model: options.model }),
      },
    });
    for await (const message of stream) {
      if (message.type === "system" && message.subtype === "init") {
        result.version = message.claude_code_version;
        result.model = message.model;
      }
      if (message.type !== "result") continue;
      const used = Object.keys(message.modelUsage ?? {});
      // Claude Code also bills small side calls to a fast model; name the one asked for when it answered.
      if (used.length > 0) result.model = options.model !== undefined && used.includes(options.model) ? options.model : used.join(", ");
      if (message.subtype === "success" && !message.is_error) {
        result.answer = message.result.trim();
        result.ok = true;
      } else {
        result.error = "result" in message && typeof message.result === "string" && message.result !== "" ? message.result : `Claude Code ended with ${message.subtype}`;
      }
    }
    if (!result.ok && result.error === undefined) result.error = "Claude Code returned no result";
  } catch (error) {
    result.error = abort.signal.aborted ? `no answer within ${Math.round((options.timeoutMs ?? 120_000) / 1000)} s` : error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timer);
    result.ms = Date.now() - started;
  }
  return result;
}
