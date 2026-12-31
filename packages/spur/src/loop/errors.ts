/** What no other attempt would change: a login that expired, a full disk, a model the service does not offer. It stops the whole run. */
export class FatalRunError extends Error {}

const FATAL = [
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

export const isFatalMessage = (text = ""): boolean => FATAL.some((pattern) => pattern.test(text));
