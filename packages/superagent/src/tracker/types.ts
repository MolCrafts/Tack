/**
 * The tracker seam (Symphony's Issue Tracker Adapter, extended with the writes
 * the orchestrator performs itself). Workers never hold tracker credentials:
 * reads, pushes and comments go through this interface, host-side.
 */
import type { Trigger } from "../core/model.js";
import type { Watch } from "../workflow.js";

export interface IssueSnapshot {
  repo: string;
  number: number;
  isPr: boolean;
  title: string;
  body: string;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  labels: string[];
  author: string;
  /** Pull requests only. */
  headRef?: string;
  headSha?: string;
  baseRef?: string;
  /** False when a pull request's head lives in a fork the bot cannot push to. */
  headPushable?: boolean;
  /** Recent discussion, oldest first, for the prompt. */
  comments: { author: string; body: string; at: string }[];
}

/** A commit's CI: "none" when the repository runs no checks on it at all. */
export type ChecksState = "pending" | "success" | "failure" | "none";

/** GitHub accepted a write, but its receipt could not be verified. Never replay it automatically. */
export class UnconfirmedWrite extends Error {}

/** A failed CI check on a commit, with what the worker needs to diagnose it (it cannot read GitHub itself). */
export interface CiFailure {
  name: string;
  conclusion: string;
  url: string;
  /** The check's own title and summary, when it reports one. */
  summary?: string;
  /** The job log, cleaned of ANSI codes and timestamps (GitHub Actions jobs only). */
  log?: string;
}

/** Network trouble or a GitHub-side outage: worth retrying without counting it against the task. */
export function isTransient(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && (status >= 500 || status === 429)) return true;
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|Could not resolve host|Connection (?:reset|timed out|refused)|The requested URL returned error: 5\d\d|RPC failed|early EOF/i.test(message);
}

export interface TrackerWriter {
  react(repo: string, commentId: number, commentType: "issue" | "review", content: "eyes" | "+1" | "rocket" | "confused"): Promise<void>;
  comment(repo: string, number: number, body: string): Promise<void>;
  /** Open a pull request for `head`, or update the open one; returns its number. */
  pullRequest(repo: string, spec: { head: string; base: string; title: string; body: string }): Promise<number>;
  /** Open an issue; returns its number. */
  openIssue(repo: string, spec: { title: string; body: string }): Promise<number>;
  /** Submit a pull request review (a comment, never an approval or a change request) on the commit it read. */
  review(repo: string, number: number, spec: { body: string; commitId?: string }): Promise<void | { id: number; url: string; author: string }>;
  /** Squash-merge a pull request, only if its head is still `sha`. */
  merge(repo: string, number: number, spec: { sha: string; title: string }): Promise<void>;
}

export interface Tracker {
  /**
   * New triggers since the last poll (cursor kept by the caller), plus what the
   * repository's `watch` asks for: new issues, the head of every open pull
   * request (the bot's own too), and the current state of the watched
   * branches' CI.
   */
  poll(repo: string, since: string | undefined, watched: { number: number; prNumber?: number; headSha?: string }[], watch: Watch): Promise<{ triggers: Trigger[]; cursor: string }>;
  /** WORKFLOW.md on the default branch, or undefined when the repository has none. */
  workflow(repo: string): Promise<string | undefined>;
  /** The repositories the bot may serve when none are configured (an App's installations). */
  repositories?(): Promise<string[]>;
  issue(repo: string, number: number): Promise<IssueSnapshot | undefined>;
  checks(repo: string, sha: string): Promise<ChecksState>;
  /** The failed checks on a commit (empty when none failed). */
  ciFailures(repo: string, sha: string): Promise<CiFailure[]>;
  defaultBranch(repo: string): Promise<string>;
  /** Whether a login may direct the bot in this repository (write access or better). */
  canDirect(repo: string, login: string): Promise<boolean>;
  /** A fetch/push URL carrying a short-lived credential; never stored or shown to a worker. */
  gitUrl(repo: string): Promise<string>;
  /** The URL a workspace's `origin` shows (no credential). */
  publicUrl(repo: string): string;
  readonly writer: TrackerWriter;
  /** Commit identity for the bot. */
  readonly identity: { name: string; email: string };
}
