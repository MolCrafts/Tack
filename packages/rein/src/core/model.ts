/**
 * The bot's durable vocabulary.
 *
 * A Trigger is one external event: a comment that mentions the bot, a manual
 * enqueue, the end of an issue or pull request, or one of the events a
 * repository's WORKFLOW.md asks the bot to watch. A Task is one issue or pull
 * request the bot reads for, keyed `owner/repo#number`; triggers attach to it.
 * An Attempt is one reading for a Task. An Effect is what the bot then says
 * on GitHub (a reaction, a comment, a review), written durably and with
 * retries.
 */

export type TriggerKind =
  | "mention" // a comment that addresses the bot
  | "enqueue" // the owner asked from the panel or a tool
  | "closed" // the issue or pull request was closed without merge
  | "merged" // the pull request was merged
  // Watched, because the repository's WORKFLOW.md asks for it (watch:):
  | "opened" // a new issue: answer it
  | "pushed"; // new commits on a pull request: review them

export interface Trigger {
  /** Stable across webhook and polling so both channels dedupe each other. */
  id: string;
  source: "webhook" | "poll" | "manual";
  kind: TriggerKind;
  repo: string;
  number: number;
  isPr: boolean;
  actor: string;
  body?: string;
  url?: string;
  /** For a mention: the comment to acknowledge with a reaction. */
  commentId?: number;
  commentType?: "issue" | "review";
  /** For `pushed`: the pull request's new head. */
  sha?: string;
  receivedAt: number;
}

export type TaskStage = "queued" | "running" | "done" | "blocked" | "cancelled";

export const ACTIVE_STAGES: readonly TaskStage[] = ["queued", "running"];

/** The id one attempt at a task is reported under. */
export const attemptId = (task: { key: string }, n: number): string => `rein/${task.key}/${n}`;

export interface AttemptRecord {
  n: number;
  /** The engine that read. */
  startedAt: number;
  endedAt?: number;
  outcome?: "done" | "failed" | "interrupted" | "stalled";
  summary?: string;
  error?: string;
}

export interface Task {
  key: string;
  repo: string;
  number: number;
  isPr: boolean;
  title: string;
  url?: string;
  stage: TaskStage;
  /** What it reads for: a question, or a review of a pull request. */
  mode: "answer" | "review";
  /** The head last reviewed. */
  reviewedSha?: string;
  /** Attempts lost to GitHub outages or network trouble; reset when an attempt finishes. */
  transientFailures?: number;
  workspace?: string;
  /** Trigger ids received but not yet given to a reader, oldest first. */
  pending: string[];
  /** Trigger ids the running attempt was given; pending again if it does not finish, a crash of this host included. */
  consumed?: string[];
  /** Trigger bodies kept with the task so a prompt can quote them after the dedupe table is pruned. */
  notes: { triggerId: string; kind: TriggerKind; actor: string; body?: string; at: number }[];
  attempts: number;
  /** Consecutive failed attempts; reset by a successful attempt or a new human trigger. */
  failures: number;
  nextRunAt?: number;
  lastError?: string;
  summary?: string;
  history: AttemptRecord[];
  createdAt: number;
  updatedAt: number;
}

export type EffectKind = "react" | "comment" | "review";

export interface Effect {
  id: string;
  /** Unique for ever (`id` counts from 1 in a new store): written into what it posts, so a repeat finds it. */
  uid: string;
  taskKey: string;
  /** Effects of one task run in seq order. */
  seq: number;
  kind: EffectKind;
  payload: Record<string, unknown>;
  tries: number;
  nextAt: number;
  /** When it was first tried; set before the write, so after a crash it is known that GitHub may have it. */
  startedAt?: number;
  doneAt?: number;
  /** Why it was given up without having failed (its task was cancelled). */
  dropped?: string;
  /** The last failure; gone once it succeeds. */
  error?: string;
}

/** What marks a comment or review as one effect's. */
export const effectMarker = (uid: string): string => `<!-- tack-effect ${uid} -->`;

/** Ignore the bot's own output even when its login changes. */
export const BOT_MARKER = "<!-- tack-rein -->";

export function fromBot(body: string | null | undefined): boolean {
  return body != null && body.includes(BOT_MARKER);
}

export function taskKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/** Symphony's failure backoff: 10 s doubling, capped. `n` is the failure count (1-based). */
export function failureBackoffMs(n: number, capMs: number): number {
  return Math.min(10_000 * 2 ** Math.max(0, n - 1), capMs);
}
