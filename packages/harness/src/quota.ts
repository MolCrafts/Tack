/**
 * One answer to "is this account's allowance spent?", for every engine. A spent
 * quota needs another account or a later day; a passing refusal (too many
 * requests, overload, a lost connection) needs only a retry, and is not quota.
 */
import type { Turn } from "./types.js";

/** Codes that say it outright: Codex's `codexErrorInfo` and Claude Code's message error. */
const SPENT_CODES: ReadonlySet<string> = new Set([
  "usageLimitExceeded", "apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded", "gatewaySpendLimitExceeded",
  "billing_error",
]);

/**
 * Codes that leave it open, so the text decides: Claude Code's `rate_limit` is
 * both a 429 and a spent subscription window, the rest only say that a request failed.
 */
const OPEN_CODES: ReadonlySet<string> = new Set([
  "other", "badRequest", "httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts",
  "rate_limit", "unknown", "invalid_request", "api_error", "blocking_limit",
]);

const SPENT_TEXT = new RegExp(
  [
    String.raw`\b(usage|session|weekly|monthly|daily|\d+-hour|spend(ing)?|billing( hard)?) limit`,
    String.raw`\bhit your (\w+ )?limit`,
    String.raw`\bquota`,
    String.raw`_quota\b`,
    String.raw`\binsufficient[ _](balance|credits?|funds)`,
    String.raw`\bcredit balance`,
    String.raw`\bout of (\w+ )?(credits?|usage)\b`,
    String.raw`\bbilling[_ ](error|details)`,
    "额度|余额|限额",
  ].join("|"),
  "i",
);
/** A quota counted by the minute is a rate limit. */
const RATE_TEXT = /\bper[ _-]?(second|minute)|\b[rt]pm\b/i;

/** Whether the text of a model-service error says the account's allowance is spent. */
export function isQuotaError(text: string | undefined): boolean {
  return text !== undefined && SPENT_TEXT.test(text) && !RATE_TEXT.test(text);
}

/** Whether a turn failed because the account's allowance is spent: by the engine's own code, by the text where the code leaves it open. */
export function isQuotaTurn(turn: Turn): boolean {
  if (turn.status !== "failed") return false;
  const { errorCode } = turn;
  if (errorCode !== undefined && SPENT_CODES.has(errorCode)) return true;
  return (errorCode === undefined || OPEN_CODES.has(errorCode)) && isQuotaError(turn.error);
}
