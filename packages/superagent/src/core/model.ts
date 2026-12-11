/**
 * The Superagent's durable vocabulary.
 *
 * A Trigger is one external event (a comment that mentions the bot, a label, a
 * review, a CI result, a manual enqueue). A Task is one issue or pull request
 * the bot works on, keyed `owner/repo#number`; triggers attach to it. An
 * Attempt is one worker run on a Task. An Effect is a side effect on GitHub
 * (reaction, comment, push, pull request) that the orchestrator performs on
 * the worker's behalf, durably and with retries.
 */

export type Driver = "codex" | "claude";

export type TriggerKind =
  | "mention" // a comment that addresses the bot
  | "labeled" // the issue got the bot's label
  | "review" // review feedback on the task's pull request
  | "checks_failed" // CI failed on the task's pull request head
  | "checks_passed" // CI passed on the task's pull request head
  | "closed" // the issue or pull request was closed without merge
  | "merged" // the task's pull request was merged
  | "enqueue"; // the owner started work from the panel or a tool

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
  /** For a CI result: the commit it is about. */
  sha?: string;
  receivedAt: number;
}

export type TaskStage = "queued" | "running" | "waiting" | "done" | "blocked" | "failed" | "cancelled";
export type WaitingOn = "ci" | "review" | "human";

export const ACTIVE_STAGES: readonly TaskStage[] = ["queued", "running", "waiting"];

export interface AttemptRecord {
  n: number;
  driver: Driver;
  startedAt: number;
  endedAt?: number;
  turns: number;
  outcome?: "ready" | "waiting" | "blocked" | "failed" | "interrupted" | "stalled";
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
  waitingOn?: WaitingOn;
  driver: Driver;
  /** Branch the worker commits on and the orchestrator pushes. */
  branch?: string;
  base?: string;
  /** Pull request carrying the work (the task itself when isPr). */
  prNumber?: number;
  /** Last sha the orchestrator pushed. */
  pushedSha?: string;
  /** The pushed sha whose CI result has been seen (checks stop being polled for it). */
  ciSha?: string;
  /** Attempts lost to GitHub outages or network trouble; reset when an attempt finishes. */
  transientFailures?: number;
  workspace?: string;
  /** Worker session to resume: a Codex thread id or a Claude session id. */
  session?: { driver: Driver; ref: string };
  /** Trigger ids received but not yet given to a worker, oldest first. */
  pending: string[];
  /** Trigger bodies kept with the task so a prompt can quote them after the dedupe table is pruned. */
  notes: { triggerId: string; kind: TriggerKind; actor: string; body?: string; at: number }[];
  attempts: number;
  /** Consecutive failed attempts; reset by a successful attempt or a new human trigger. */
  failures: number;
  nextRunAt?: number;
  /** Set on restart recovery; told to the next worker once. */
  recoveryNote?: string;
  lastError?: string;
  summary?: string;
  history: AttemptRecord[];
  createdAt: number;
  updatedAt: number;
}

export type EffectKind = "react" | "comment" | "push" | "pull_request";

export interface Effect {
  id: string;
  taskKey: string;
  /** Effects of one task run in seq order; a push must land before its pull request. */
  seq: number;
  kind: EffectKind;
  payload: Record<string, unknown>;
  tries: number;
  nextAt: number;
  doneAt?: number;
  error?: string;
}

/**
 * Hidden marker on everything the bot writes to GitHub. With a fixed token
 * (development) the bot posts as a person, so its login alone cannot tell its
 * own comments apart; the marker can, and keeps it from triggering itself.
 */
export const BOT_MARKER = "<!-- tack-superagent -->";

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
