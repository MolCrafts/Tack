/** What a Claude Code result message says, as the harness contract's {@link Turn}. */
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Turn, TurnUsage } from "../types.js";

/**
 * Whether `result` answers the message sent as `uuid`. Claude Code also opens
 * turns of its own (a background task finished) and names the messages each turn
 * took; a result that names none is ours unless it says who else opened the turn.
 */
export function answers(result: SDKResultMessage, uuid: string): boolean {
  const named = [...(result.user_message_uuids ?? []), ...(result.user_message_uuid === undefined ? [] : [result.user_message_uuid])];
  if (named.length > 0) return named.includes(uuid);
  return result.origin === undefined || result.origin.kind === "human";
}

/** Claude Code counts cached input beside `input_tokens`; the contract counts it inside. */
function usageOf(usage: SDKResultMessage["usage"] | undefined): TurnUsage | undefined {
  if (usage === undefined) return undefined;
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  return { inputTokens: usage.input_tokens + read + written, cachedInputTokens: read, cacheWriteInputTokens: written, outputTokens: usage.output_tokens };
}

/**
 * The turn a result ends. `stopped`: an interrupt was asked for while it ran;
 * `messageError`: the error code of the turn's last assistant message.
 */
export function turnOf(result: SDKResultMessage, { stopped, messageError }: { stopped: boolean; messageError?: string }): Turn {
  const usage = usageOf(result.usage);
  const used = usage === undefined ? {} : { usage };
  const reason = result.terminal_reason;
  const aborted = reason === "aborted_streaming" || reason === "aborted_tools";
  const succeeded = result.subtype === "success" && !result.is_error;
  if (aborted || (stopped && !succeeded)) return { status: "interrupted", ...used };
  if (succeeded) return { status: "completed", answer: result.result, ...used };
  const said = result.subtype === "success" ? result.result : result.errors.join("\n");
  const code = messageError ?? (result.subtype === "success" ? undefined : result.startup_failure_reason) ?? (reason === "completed" ? undefined : reason);
  return { status: "failed", error: said === "" ? result.subtype : said, ...(code !== undefined && { errorCode: code }), ...used };
}
