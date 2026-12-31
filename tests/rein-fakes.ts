/** Test doubles: a scripted tracker over a local bare "remote", and a scripted reader. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Trigger } from "../packages/rein/src/core/model.ts";
import type { Reading, ReadSpec, Review } from "../packages/rein/src/reading.ts";
import type { IssueSnapshot, Tracker } from "../packages/rein/src/tracker/types.ts";
import type { Watch } from "../packages/rein/src/workflow.ts";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

/** A bare upstream with one commit on main (and optional extra files). */
export function upstream(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "rein-up-"));
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(join(seed, "README.md"), "# demo\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(seed, name), text);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", bare, "main");
  return bare;
}

export class FakeTracker implements Tracker {
  issues = new Map<string, IssueSnapshot>();
  queue: Trigger[] = [];
  /** Errors `issue()` throws next, one per call (simulates GitHub outages). */
  issueErrors: Error[] = [];
  calls: { kind: string; args: unknown[] }[] = [];
  denied = new Set<string>(["stranger"]);
  failComments = false;
  /** Every write to GitHub fails while true. */
  down = false;
  /** Writes GitHub accepts while the answer is lost, one per entry. */
  lostReceipts = 0;
  /** What `canDirect()` throws next, one per call. */
  permissionErrors: Error[] = [];
  /** WORKFLOW.md on the default branch, per repository. */
  workflows = new Map<string, string>();
  /** The `watch` each poll was given. */
  polledWatch: Watch[] = [];
  /** What `repositories()` lists (an App's installations); undefined: the tracker cannot list. */
  installed: string[] | undefined;

  readonly remote: string;
  constructor(remote: string) { this.remote = remote; }

  addIssue(repo: string, number: number, patch: Partial<IssueSnapshot> = {}): IssueSnapshot {
    const issue: IssueSnapshot = { repo, number, isPr: false, title: `Issue ${number}`, body: "What does it print?", url: `https://github.test/${repo}/issues/${number}`, state: "open", merged: false, author: "alice", comments: [], ...patch };
    this.issues.set(`${repo}#${number}`, issue);
    return issue;
  }

  async poll(_repo: string, _since: string | undefined, watch: Watch) {
    this.polledWatch.push(watch);
    return { triggers: this.queue.splice(0), cursor: new Date().toISOString() };
  }
  async workflow(repo: string) {
    return this.workflows.get(repo);
  }
  get repositories(): (() => Promise<string[]>) | undefined {
    const installed = this.installed;
    return installed === undefined ? undefined : async () => installed;
  }
  async issue(repo: string, number: number) {
    const error = this.issueErrors.shift();
    if (error !== undefined) throw error;
    return this.issues.get(`${repo}#${number}`);
  }
  async defaultBranch() {
    return "main";
  }
  async canDirect(_repo: string, login: string) {
    const error = this.permissionErrors.shift();
    if (error !== undefined) throw error;
    return !this.denied.has(login);
  }
  async posted(_repo: string, _what: unknown, marker: string) {
    return this.calls.some((c) => JSON.stringify(c.args).includes(marker));
  }
  async gitRemote(): Promise<{ url: string; token?: string }> {
    return { url: this.remote };
  }
  /** A write: refused while GitHub is down; kept, but unanswered, when its receipt is lost. */
  private write(kind: string, args: unknown[]): void {
    if (this.down || (kind === "comment" && this.failComments)) throw new Error("GitHub is down");
    this.calls.push({ kind, args });
    if (this.lostReceipts > 0) {
      this.lostReceipts -= 1;
      throw new Error("socket hang up");
    }
  }
  readonly writer = {
    react: async (...args: unknown[]) => this.write("react", args),
    comment: async (...args: unknown[]) => this.write("comment", args),
    review: async (...args: unknown[]) => this.write("review", args),
  };

  kinds(): string[] {
    return this.calls.map((c) => c.kind);
  }

  comments(): string[] {
    return this.calls.filter((c) => c.kind === "comment").map((c) => String(c.args[2]));
  }
}

export type Script = (spec: ReadSpec) => Promise<Reading> | Reading;

/** A review that names the checkout's head, as a reader has to. */
export const reviewed = (cwd: string, more: Partial<Review> = {}): Reading => ({ answer: "", structured: { head_sha: git(cwd, "rev-parse", "HEAD"), summary: "Clean.", problems: [], suggestions: [], ...more } });

/** Answers, and finds nothing in a review. */
export const reads: Script = ({ cwd, schema }) => (schema === undefined ? { answer: "It prints hello." } : reviewed(cwd));

/** A reader that says nothing until it is interrupted; `started` settles once it reads. */
export function hangs(): { script: Script; started: Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  const script: Script = ({ signal }) => {
    resolve();
    return new Promise((_done, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)));
  };
  return { script, started: promise };
}

export function mention(repo: string, number: number, id: number, body = "@mokoton what does it print?", actor = "alice"): Trigger {
  return { id: `comment:${id}`, source: "webhook", kind: "mention", repo, number, isPr: false, actor, body, commentId: id, commentType: "issue", receivedAt: Date.now() };
}

type BrowserTask = ReturnType<import("../packages/rein/src/core/engine.ts").Engine["snapshot"]>["tasks"][number];
export function reinSnapshot(now = Date.now()) {
  const repos = ["lab/solver", "lab/analysis"];
  function task(number: number, title: string, mode: BrowserTask["mode"], stage: BrowserTask["stage"], extra: Partial<BrowserTask> = {}): BrowserTask {
    const repo = repos[Number(number > 100)]!;
    return {
      key: `${repo}#${number}`,
      repo,
      number,
      title,
      mode,
      stage,
      isPr: mode === "review",
      url: `https://github.com/${repo}/issues/${number}`,
      attempts: 1,
      failures: 0,
      pending: [],
      notes: [{ triggerId: "note", kind: mode === "review" ? "pushed" : "mention", actor: "maintainer", at: now - 600_000, body: title }],
      createdAt: now - 600_000,
      updatedAt: now,
      history: [{ n: 1, startedAt: now - 580_000, endedAt: now - 5000, outcome: "done" }],
      ...extra,
    };
  }
  return {
    config: { repos, botLogin: "lab[bot]", trigger: "@lab", maxAttempts: 3, pollIntervalMs: 30_000, webhook: false },
    paused: false,
    running: 1,
    maxWorkers: 2,
    health: { lastPollAt: now - 12_000, pollFailures: 0, pollError: undefined, tickError: undefined },
    effects: { pending: 0, failed: [] },
    tasks: [
      task(53, "Sparse matrix changes", "review", "running", {
        history: [{ n: 1, startedAt: now - 65_000 }],
        live: { attempt: 1, startedAt: now - 65_000, lastEventAt: now, events: [{ at: now, type: "message", text: "Checking the new matrix fixtures." }] },
      }),
      task(61, "How do I enable GPU support?", "answer", "done", { summary: "Linked the installation instructions." }),
      task(62, "Rename the solver", "review", "done", { reviewedSha: "111111122222", updatedAt: now - 2 * 86_400_000 }),
      task(121, "Where is the reference data?", "answer", "blocked", { lastError: "The reader said nothing.", failures: 3 }),
      task(123, "What is in the results directory?", "answer", "queued", { history: [], nextRunAt: now + 60_000, failures: 1 }),
    ],
    watch: Object.fromEntries(repos.map((r) => [r, { issues: false, pullRequests: r === repos[0] }])),
  };
}
