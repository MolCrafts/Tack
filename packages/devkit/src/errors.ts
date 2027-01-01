/**
 * Shared error classification for Tack's development plugins (`@tack/spur`,
 * `@tack/rein`): distinguishes unrecoverable environment failures (auth,
 * quota, disk full, unsupported model, missing git repo) from transient
 * outages and task-level failures.
 */

export type ErrorKind = "fatal" | "transient" | "other";

/** Thrown when an unrecoverable environment or configuration fault stops work immediately. */
export class FatalRunError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FatalRunError";
  }
}

const FATAL_PATTERNS = [
  /\busageLimitExceeded\b/i,
  /\busage limit reached\b/i,
  /\binsufficient_quota\b/i,
  /\bcredit balance is too low\b/i,
  /\bunauthorized\b/i,
  /\binvalid[_ -]?api[_ -]?key\b/i,
  /\bauthentication failed\b/i,
  /\bnot logged in\b/i,
  /\bmodel(?:\s+['"`][^'"`]+['"`])?\s+is not supported\b/i,
  /\bENOSPC\b/,
  /\bno space left on device\b/i,
  /\bnot a git repository\b/i,
  // An agent that may only read has read nothing there (@tack/codex): no fault of the item.
  /\brefuses Codex's sandbox\b/i,
];

const TRANSIENT_PATTERNS = [
  /\b(?:408|429|502|503|504)\b/,
  /\brate ?limit/i,
  /\btoo many requests\b/i,
  /\boverloaded\b/i,
  /\bat capacity\b/i,
  /\b(?:subagent limit reached|active child limit)\b/i,
  /\bstream disconnected\b/i,
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE)\b/,
  /^stalled:/i,
];

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a failure message indicates an unrecoverable environment condition. */
export function isFatalMessage(text: string | undefined): boolean {
  if (!text) return false;
  return FATAL_PATTERNS.some((pattern) => pattern.test(text));
}

export function classifyError(error: unknown): ErrorKind {
  if (error instanceof FatalRunError) return "fatal";
  const text = errorText(error);
  if (isFatalMessage(text)) return "fatal";
  if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(text))) return "transient";
  return "other";
}
