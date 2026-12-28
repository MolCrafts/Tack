/**
 * molab's execution states (`workspace/domain.py`, `ExecutionStatus`), and the
 * one Tack adds: `lost`, an execution molab can no longer be asked about. Read
 * by the session ledger and by the Research canvas.
 */
const LIVE: ReadonlySet<string> = new Set(["created", "queued", "running", "finalizing"]);

/** `stopped` is an end of the attempt too: a later one resumes it. */
export const TERMINAL: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled", "interrupted", "stopped", "lost"]);

/** Neither going on nor over as far as Tack knows: a newer molab's state. It is followed on, and said once. */
export const isUnknown = (status: string): boolean => !LIVE.has(status) && !TERMINAL.has(status);
