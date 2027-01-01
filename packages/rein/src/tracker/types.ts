/**
 * What the bot needs of GitHub: to hear, to look, and to say something. Readers
 * never hold its credentials; everything goes through this interface,
 * host-side.
 */
import { errorText, FatalRunError, isFatalMessage } from "@tack/devkit";
import type { Trigger } from "../core/model.js";
import type { GitRemote } from "../util/git.js";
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
  author: string;
  /** Pull requests only. */
  headSha?: string;
  baseRef?: string;
  /** Recent discussion, oldest first, for the prompt. */
  comments: { author: string; body: string; at: string }[];
}

/** GitHub accepted a write, but its receipt could not be verified. Never replay it automatically. */
export class UnconfirmedWrite extends Error {}

/** Something the bot wrote, for `posted()`; `since` (epoch ms) is when it was first tried. */
export type Written = { kind: "comment" | "review"; number: number; since: number };

/** Network trouble, a rate limit, an outage of GitHub or a full model service: worth retrying without counting it against the task. */
export function isTransient(error: unknown): boolean {
  if (error instanceof FatalRunError || isFatalMessage(errorText(error))) return false;
  const { status, rateLimited } = (error ?? {}) as { status?: unknown; rateLimited?: unknown };
  if (rateLimited === true || (error instanceof Error && error.name === "TimeoutError")) return true;
  if (typeof status === "number" && (status >= 500 || status === 429)) return true;
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|Could not resolve host|Connection (?:reset|timed out|refused)|The requested URL returned error: 5\d\d|RPC failed|early EOF|rate.?limit|too many requests|overloaded|at capacity|stream (?:error|disconnected|closed)/i.test(message);
}

export interface TrackerWriter {
  react(repo: string, commentId: number, commentType: "issue" | "review", content: "eyes" | "+1" | "rocket" | "confused"): Promise<void>;
  comment(repo: string, number: number, body: string): Promise<void>;
  /** Submit a pull request review (a comment, never an approval or a change request) on the commit it read. */
  review(repo: string, number: number, spec: { body: string; commitId: string }): Promise<void>;
}

export interface Tracker {
  /**
   * Mentions since the last poll (cursor kept by the caller), plus what the
   * repository's `watch` asks for: new issues, and the head of every open pull
   * request.
   */
  poll(repo: string, since: string | undefined, watch: Watch): Promise<{ triggers: Trigger[]; cursor: string }>;
  /** WORKFLOW.md on the default branch, or undefined when the repository has none. */
  workflow(repo: string): Promise<string | undefined>;
  /** The repositories the bot may serve when none are configured (an App's installations). */
  repositories?(): Promise<string[]>;
  issue(repo: string, number: number): Promise<IssueSnapshot | undefined>;
  defaultBranch(repo: string): Promise<string>;
  /** Whether a login may direct the bot in this repository (write access or better). */
  canDirect(repo: string, login: string): Promise<boolean>;
  /** Whether a comment or review whose body carries `marker` is there: a write whose answer was lost. */
  posted(repo: string, what: Written, marker: string): Promise<boolean>;
  /** Where to fetch from, with a short-lived token; never stored or shown to a reader. */
  gitRemote(repo: string): Promise<GitRemote>;
  readonly writer: TrackerWriter;
}
