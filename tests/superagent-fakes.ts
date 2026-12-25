/** Test doubles: a scripted tracker over a local bare "remote", and a scripted worker. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Trigger } from "../packages/superagent/src/core/model.ts";
import type { ChecksState, CiFailure, IssueSnapshot, Tracker } from "../packages/superagent/src/tracker/types.ts";
import type { OpenSpec, TurnResult, WorkerDriver, WorkerSession } from "../packages/superagent/src/worker/types.ts";
import type { Watch } from "../packages/superagent/src/workflow.ts";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

/** A bare upstream with one commit on main (and optional extra files). */
export function upstream(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "superagent-up-"));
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
  checksState = new Map<string, ChecksState>();
  ciFailuresBySha = new Map<string, CiFailure[]>();
  /** Errors `issue()` throws next, one per call (simulates GitHub outages). */
  issueErrors: Error[] = [];
  calls: { kind: string; args: unknown[] }[] = [];
  denied = new Set<string>(["stranger"]);
  nextPr = 100;
  nextIssue = 500;
  failComments = false;
  /** WORKFLOW.md on the default branch, per repository. */
  workflows = new Map<string, string>();
  /** The `watch` each poll was given. */
  polledWatch: Watch[] = [];
  /** What `repositories()` lists (an App's installations); undefined: the tracker cannot list. */
  installed: string[] | undefined;

  readonly remote: string;
  constructor(remote: string) { this.remote = remote; }

  addIssue(repo: string, number: number, patch: Partial<IssueSnapshot> = {}): IssueSnapshot {
    const issue: IssueSnapshot = { repo, number, isPr: false, title: `Issue ${number}`, body: "Please add hello.txt", url: `https://github.test/${repo}/issues/${number}`, state: "open", merged: false, labels: [], author: "alice", comments: [], ...patch };
    this.issues.set(`${repo}#${number}`, issue);
    return issue;
  }

  /** Watched shas seen by each poll (as the GitHub tracker would check them). */
  polledShas: string[][] = [];

  async poll(repo: string, _since: string | undefined, watched: { number: number; prNumber?: number; headSha?: string }[] = [], watch?: Watch) {
    if (watch !== undefined) this.polledWatch.push(watch);
    const triggers = this.queue.splice(0);
    this.polledShas.push(watched.flatMap((w) => (w.headSha !== undefined ? [w.headSha] : [])));
    for (const w of watched) {
      if (w.prNumber === undefined || w.headSha === undefined) continue;
      const state = this.checksState.get(w.headSha) ?? "pending";
      if (state === "pending" || state === "none") continue;
      triggers.push({ id: `checks:${w.prNumber}:${w.headSha}:${state}`, source: "poll", kind: state === "failure" ? "checks_failed" : "checks_passed", repo, number: w.number, isPr: false, actor: "", sha: w.headSha, receivedAt: 0 });
    }
    return { triggers, cursor: new Date().toISOString() };
  }
  async workflow(repo: string) {
    return this.workflows.get(repo);
  }
  get repositories(): (() => Promise<string[]>) | undefined {
    const installed = this.installed;
    return installed === undefined ? undefined : async () => installed;
  }
  async ciFailures(_repo: string, sha: string) {
    return this.ciFailuresBySha.get(sha) ?? [];
  }
  async issue(repo: string, number: number) {
    const error = this.issueErrors.shift();
    if (error !== undefined) throw error;
    return this.issues.get(`${repo}#${number}`);
  }
  async checks(_repo: string, sha: string) {
    return this.checksState.get(sha) ?? "pending";
  }
  async defaultBranch() {
    return "main";
  }
  async canDirect(_repo: string, login: string) {
    return !this.denied.has(login);
  }
  async gitUrl() {
    return this.remote;
  }
  publicUrl(repo: string) {
    return `https://github.test/${repo}.git`;
  }
  readonly identity = { name: "tack[bot]", email: "tack[bot]@users.noreply.github.com" };
  readonly writer = {
    react: async (...args: unknown[]) => void this.calls.push({ kind: "react", args }),
    comment: async (...args: unknown[]) => {
      if (this.failComments) throw new Error("GitHub is down");
      this.calls.push({ kind: "comment", args });
    },
    pullRequest: async (...args: unknown[]) => {
      this.calls.push({ kind: "pr", args });
      return this.nextPr++;
    },
    openIssue: async (repo: string, spec: { title: string; body: string }) => {
      this.calls.push({ kind: "issue", args: [repo, spec] });
      const number = this.nextIssue++;
      this.addIssue(repo, number, { title: spec.title, body: spec.body, author: "tack[bot]" });
      return number;
    },
    review: async (...args: unknown[]) => void this.calls.push({ kind: "review", args }),
    merge: async (...args: unknown[]) => void this.calls.push({ kind: "merge", args }),
  };

  comments(): string[] {
    return this.calls.filter((c) => c.kind === "comment").map((c) => String(c.args[2]));
  }
}

export type Script = (turn: { cwd: string; text: string; n: number; spec: OpenSpec }) => Promise<TurnResult> | TurnResult;

export class FakeDriver implements WorkerDriver {
  readonly name: "codex" | "claude";
  opened: OpenSpec[] = [];
  prompts: string[] = [];
  private sessions = 0;

  private readonly script: Script;
  constructor(
    script: Script,
    name: "codex" | "claude" = "codex",
  ) {
    this.script = script;
    this.name = name;
  }

  async open(spec: OpenSpec): Promise<WorkerSession> {
    this.opened.push(spec);
    const ref = spec.resume ?? `sess-${++this.sessions}`;
    let n = 0;
    const script = this.script;
    const prompts = this.prompts;
    return {
      ref,
      resumed: spec.resume !== undefined,
      async turn(text: string) {
        prompts.push(text);
        spec.onEvent({ type: "turn" });
        return script({ cwd: spec.cwd, text, n: ++n, spec });
      },
      async close() {},
    };
  }
}

export function result(status: "ready" | "waiting" | "blocked", summary: string, extra = ""): string {
  return `${extra}\n<tack-result>${JSON.stringify({ status, summary, title: "Add hello" })}</tack-result>`;
}

/** A worker turn that writes a file and commits it. */
export function commitFile(cwd: string, name: string, text: string): void {
  writeFileSync(join(cwd, name), text);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", `add ${name}`);
}

export function mention(repo: string, number: number, id: number, body = "@tack please add hello.txt", actor = "alice"): Trigger {
  return { id: `comment:${id}`, source: "webhook", kind: "mention", repo, number, isPr: false, actor, body, commentId: id, commentType: "issue", receivedAt: Date.now() };
}

type BrowserTask = ReturnType<import("../packages/superagent/src/core/engine.ts").Engine["snapshot"]>["tasks"][number];
export function superagentSnapshot(now = Date.now()) {
  const repos = ["lab/solver", "lab/analysis"];
  function task(
    number: number,
    title: string,
    origin: BrowserTask["origin"],
    stage: BrowserTask["stage"],
    extra: Partial<BrowserTask> = {},
  ): BrowserTask {
    const repo = repos[Number(number > 100)]!;
    return {
      key: repo + "#" + number,
      repo,
      number,
      title,
      origin,
      stage,
      driver: "codex",
      isPr: origin === "review",
      base: "main",
      url: "https://github.com/" + repo + "/issues/" + number,
      attempts: 1,
      failures: 0,
      pending: [],
      notes: [{ triggerId: "note", kind: "mention", actor: "maintainer", at: now - 600000, body: title }],
      createdAt: now - 600000,
      updatedAt: now,
      history: [{ n: 1, driver: "codex", startedAt: now - 580000, endedAt: now - 5000, turns: 4, outcome: "ready" }],
      ...extra,
    };
  }
  const tasks = [
    task(41, "Restore the build after the compiler update", "ci", "waiting", {
      attempts: 3,
      brokenSha: "a6e981241",
      pushedSha: "57a7301bb",
      prNumber: 63,
      waitingOn: "ci",
      summary: "Updated compiler flags and pushed the fix. Waiting for the checks on PR #63.",
    }),
    task(53, "Review the sparse matrix changes", "review", "running", {
      history: [],
      live: {
        attempt: 1,
        driver: "codex",
        startedAt: now - 65000,
        lastEventAt: now,
        events: [{ at: now, type: "message", text: "Checking the new matrix fixtures." }],
      },
    }),
    task(56, "Confirm the target platform", "request", "waiting", {
      waitingOn: "human",
      summary: "Which architecture should the release support?",
    }),
    task(61, "How do I enable GPU support?", "reply", "done", { summary: "Linked the installation instructions." }),
    ...[62, 67, 68].map((n) => task(n, "Build question " + n, "reply", "done")),
    task(121, "Refresh the benchmark data", "request", "blocked", {
      lastError: "The reference dataset is unavailable.",
      history: [],
      failures: 1,
    }),
    task(123, "Document the results directory", "reply", "running", { history: [] }),
  ];
  return {
    config: { repos, defaultDriver: "codex", botLogin: "lab[bot]", trigger: "@lab" },
    paused: false,
    health: { lastPollAt: now - 12000, pollFailures: 0 },
    effects: { failed: [] },
    tasks,
    watch: Object.fromEntries(repos.map((r) => [r, { ci: ["main"], issues: true, pullRequests: true }])),
  };
}
