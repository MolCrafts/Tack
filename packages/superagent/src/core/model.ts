/**
 * The Superagent's durable vocabulary.
 *
 * A Trigger is one external event (a comment that mentions the bot, a label, a
 * review, a CI result, a manual enqueue, or one of the events a repository's
 * WORKFLOW.md asks the bot to watch: a new issue, new commits on a pull
 * request, a red branch). A Task is one issue or pull request
 * the bot works on, keyed `owner/repo#number`; triggers attach to it. An
 * Attempt is one worker run on a Task. An Effect is a side effect on GitHub
 * (reaction, comment, push, pull request) that the orchestrator performs on
 * the worker's behalf, durably and with retries.
 */

import type { ChecksState } from "../tracker/types.js";

export type Driver = "codex" | "claude";

export type TriggerKind =
  | "mention" // a comment that addresses the bot
  | "labeled" // the issue got the bot's label
  | "review" // review feedback on the task's pull request
  | "checks_failed" // CI failed on the task's pull request head
  | "checks_passed" // CI passed on the task's pull request head
  | "closed" // the issue or pull request was closed without merge
  | "merged" // the task's pull request was merged
  | "enqueue" // the owner started work from the panel or a tool
  // Watched, because the repository's WORKFLOW.md asks for it (watch:):
  | "opened" // a new issue: answer it
  | "pushed" // new commits on someone's pull request: review them
  | "branch_failed"; // CI failed on a watched branch: fix it in a pull request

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
  /** For a CI result: the commit it is about; for `pushed`, the pull request's new head. */
  sha?: string;
  /** For `branch_failed`: the branch whose CI failed. */
  branch?: string;
  /** For `labeled`: when the label was put on (epoch ms). */
  at?: number;
  receivedAt: number;
}

/**
 * What a task was started for, which decides how an attempt ends:
 * `request` (a person asked: commit, push, open or update a pull request),
 * `reply` (answer a new issue in a comment, read-only), `review` (review a
 * pull request, read-only, posted as a review) and `ci` (fix a red branch in
 * a pull request; the task's issue records the failure).
 */
export type TaskOrigin = "request" | "reply" | "review" | "ci";

export type TaskStage = "queued" | "running" | "waiting" | "done" | "blocked" | "failed" | "cancelled";
export type WaitingOn = "ci" | "review" | "human";

export const ACTIVE_STAGES: readonly TaskStage[] = ["queued", "running", "waiting"];

/** The id one attempt at a task is reported under. */
export const attemptId = (task: { key: string }, n: number): string => `superagent/${task.key}/${n}`;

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
  /** Absent on tasks stored before origins existed: those are requests. */
  origin?: TaskOrigin;
  /** ci: the red commit, and the branch it is on (the fix's base). */
  brokenSha?: string;
  /** review: the head last reviewed. */
  reviewedSha?: string;
  /** A fix's pushed head that an independent review found nothing to change in: merged once its CI allows. */
  approvedSha?: string;
  /** The head a merge was asked for (asked once per head). */
  mergeSha?: string;
  driver: Driver;
  /** The worker a person with write access asked for (`/codex`, `/claude`); wins over WORKFLOW.md and the default. */
  driverChoice?: Driver;
  /** Branch the worker commits on and the orchestrator pushes. */
  branch?: string;
  base?: string;
  /** Pull request carrying the work (the task itself when isPr). */
  prNumber?: number;
  /** Last sha the orchestrator pushed. */
  pushedSha?: string;
  /** What GitHub last said of a pushed commit's CI as a whole. A merge asks again. */
  ci?: { sha: string; state: ChecksState };
  /** Written by versions before `ci`: a sha whose result was seen, not what it was. Read as unknown, dropped when `ci` is written. */
  ciSha?: string;
  /** Attempts lost to GitHub outages or network trouble; reset when an attempt finishes. */
  transientFailures?: number;
  workspace?: string;
  /** Worker session to resume: a Codex thread id or a Claude session id. */
  session?: { driver: Driver; ref: string };
  /** Trigger ids received but not yet given to a worker, oldest first. */
  pending: string[];
  /** Trigger ids the running attempt was given; pending again if it does not finish, a crash of this host included. */
  consumed?: string[];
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

/** `issue` opens the issue of a red branch, which becomes the fix's task; until then its `taskKey` names the branch. */
export type EffectKind = "react" | "comment" | "push" | "pull_request" | "review" | "merge" | "issue";

export interface Effect {
  id: string;
  /** Unique for ever (`id` counts from 1 in a new store): written into what it posts, so a repeat finds it. Absent on effects stored before it existed. */
  uid?: string;
  taskKey: string;
  /** Effects of one task run in seq order; a push must land before its pull request. */
  seq: number;
  kind: EffectKind;
  payload: Record<string, unknown>;
  tries: number;
  nextAt: number;
  /** When it was first tried; set before the write, so after a crash it is known that GitHub may have it. */
  startedAt?: number;
  doneAt?: number;
  /** Why it was given up without having failed (its task was cancelled, CI turned red before a merge). */
  dropped?: string;
  /** The last failure; gone once it succeeds. */
  error?: string;
}

/** What marks a comment, review or issue as one effect's. */
export const effectMarker = (uid: string): string => `<!-- tack-effect ${uid} -->`;

/** Ignore the bot's own output even when its login changes. */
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

/** The worker named in a request (`/codex`, `/claude`). */
export function namedDriver(body: string | undefined): Driver | undefined {
  return /(^|\s)\/(codex|claude)\b/i.exec(body ?? "")?.[2]?.toLowerCase() as Driver | undefined;
}
