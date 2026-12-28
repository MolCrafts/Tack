/**
 * GitHub as a Tracker: REST reads for polling and reconciliation, and the
 * orchestrator's writes (reactions, comments, pull requests). The same
 * trigger ids come out of polling here and out of webhook.ts, so the two
 * channels dedupe each other in the engine's intake.
 */
import { fromBot, type Trigger } from "../../core/model.js";
import { UnconfirmedWrite, type ChecksState, type CiFailure, type IssueSnapshot, type Tracker, type TrackerWriter, type Written } from "../types.js";
import type { GitRemote } from "../../util/git.js";
import type { Watch } from "../../workflow.js";
import { AppAuth, type GitHubAuth } from "./auth.js";
import { GitHubError, githubError } from "./error.js";

export interface GitHubTrackerOptions {
  apiUrl: string;
  auth: AppAuth;
  /** Optional development credentials, restricted to REST reads and Git. */
  readAuth?: GitHubAuth;
  trigger: string;
  label: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
/** A request GitHub never answers is over by then; it counts as an outage. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How much of a discussion a task is given: its latest comments. */
const MAX_COMMENTS = 30;
const MAX_CI_FAILURES = 4;
const MAX_LOG_CHARS = 2_000_000;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

/** A job log without ANSI colour codes or the per-line timestamps GitHub prefixes. */
export function cleanLog(raw: string): string {
  const text = raw.replace(ANSI, "").replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/gm, "");
  return text.length > MAX_LOG_CHARS ? text.slice(-MAX_LOG_CHARS) : text;
}

/** Does this comment body address the bot? (the trigger, e.g. `@tack-bot`, as a whole word, any case.) */
export function mentions(body: string | null | undefined, trigger: string): boolean {
  if (!body) return false;
  const escaped = trigger.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w@/-])${escaped}(?![\\w-])`, "i").test(body);
}

/** The web origin for an API base: api.github.com → github.com; GHES …/api/v3 → its host. */
export function webOrigin(apiUrl: string): string {
  const url = new URL(apiUrl);
  if (url.hostname === "api.github.com") return "https://github.com";
  return `${url.protocol}//${url.host}`;
}

interface RawComment {
  id: number;
  body: string | null;
  user: { login: string; type?: string } | null;
  html_url: string;
  issue_url?: string;
  pull_request_url?: string;
  created_at: string;
  updated_at: string;
}

export class GitHubTracker implements Tracker {
  private readonly readAuth: GitHubAuth;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly permissions = new Map<string, { ok: boolean; at: number }>();
  private readonly defaults = new Map<string, string>();
  readonly writer: TrackerWriter;
  readonly identity: { name: string; email: string };

  constructor(private readonly options: GitHubTrackerOptions) {
    if (!(options.auth instanceof AppAuth)) throw new Error("Superagent writes require GitHub App authentication");
    this.readAuth = options.readAuth ?? options.auth;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.identity = { name: options.auth.botLogin, email: `${options.auth.botLogin}@users.noreply.github.com` };
    this.writer = {
      react: async (repo, commentId, commentType, content) => {
        const path = commentType === "review" ? `/repos/${repo}/pulls/comments/${commentId}/reactions` : `/repos/${repo}/issues/comments/${commentId}/reactions`;
        await this.postAsBot(repo, path, { content });
      },
      comment: async (repo, number, body) => {
        await this.postAsBot(repo, `/repos/${repo}/issues/${number}/comments`, { body });
      },
      openIssue: async (repo, spec) => {
        const created = (await this.request(repo, "POST", `/repos/${repo}/issues`, spec)) as { number: number };
        return created.number;
      },
      review: async (repo, number, spec) => {
        const review = await this.postAsBot(repo, `/repos/${repo}/pulls/${number}/reviews`, {
          body: spec.body,
          event: "COMMENT",
          ...(spec.commitId !== undefined && { commit_id: spec.commitId }),
        });
        if (!review.html_url || (spec.commitId !== undefined && review.commit_id !== spec.commitId))
          throw new UnconfirmedWrite(`GitHub did not confirm the review URL and commit for ${repo}#${number}. Check the PR before retrying.`);
        return { id: review.id, url: review.html_url, author: review.user.login };
      },
      merge: async (repo, number, spec) => {
        await this.request(repo, "PUT", `/repos/${repo}/pulls/${number}/merge`, { merge_method: "squash", sha: spec.sha, commit_title: `${spec.title} (#${number})` });
      },
      pullRequest: async (repo, spec) => {
        const owner = repo.split("/")[0];
        const open = (await this.request(repo, "GET", `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${spec.head}`)}`)) as { number: number }[];
        if (open[0] !== undefined) return open[0].number;
        const created = (await this.request(repo, "POST", `/repos/${repo}/pulls`, spec)) as { number: number };
        return created.number;
      },
    };
  }

  private async postAsBot(repo: string, path: string, body: unknown) {
    const receipt = (await this.request(repo, "POST", path, body)) as {
      id: number; user: { login: string; type: string }; html_url?: string; commit_id?: string;
    } | undefined;
    if (!receipt || !Number.isSafeInteger(receipt.id) || receipt.id < 1 ||
        receipt.user?.type !== "Bot" || !this.own(receipt.user.login)) {
      throw new UnconfirmedWrite(`GitHub did not confirm ${this.identity.name} as the author at ${path}. Check GitHub before retrying.`);
    }
    return receipt;
  }

  async request(repo: string, method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<unknown> {
    const token = await (method === "GET" ? this.readAuth : this.options.auth).token(repo);
    const response = await this.fetchImpl(`${this.options.apiUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "tack-superagent",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (!response.ok) throw githubError(`GitHub ${method} ${path}`, response, text);
    try {
      return text === "" ? undefined : JSON.parse(text);
    } catch (error) {
      if (method === "GET") throw error;
      throw new UnconfirmedWrite(`GitHub returned an unreadable receipt for ${method} ${path}. Check GitHub before retrying.`);
    }
  }

  /** A plain-text endpoint (job logs redirect to blob storage; fetch drops the token on the cross-origin hop). */
  private async requestText(repo: string, path: string): Promise<string> {
    const token = await this.readAuth.token(repo);
    const response = await this.fetchImpl(`${this.options.apiUrl}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tack-superagent" } });
    const text = await response.text();
    if (!response.ok) throw githubError(`GitHub GET ${path}`, response, text);
    return text;
  }

  /** A list in full, up to `max` pages; `of` takes it out of the answer where GitHub wraps it. */
  private async pages<T>(repo: string, path: string, max = 5, of: (answer: unknown) => T[] = (answer) => answer as T[]): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= max; page++) {
      const batch = of(await this.request(repo, "GET", `${path}${sep}per_page=100&page=${page}`));
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  private own(login: string | undefined): boolean {
    return typeof login === "string" && login.toLowerCase() === this.identity.name.toLowerCase();
  }

  async poll(repo: string, since: string | undefined, watched: { number: number; prNumber?: number; headSha?: string }[], watch: Watch): Promise<{ triggers: Trigger[]; cursor: string }> {
    const startedAt = this.now();
    // Overlap the window a little; ids dedupe anything seen twice.
    const cursor = new Date(startedAt - 10_000).toISOString();
    const base = { source: "poll" as const, repo, receivedAt: startedAt };
    // A watched branch is red now or not: its state is read on every poll, the first one included.
    const triggers: Trigger[] = await this.redBranches(repo, watch.ci, base);
    // So is each open pull request's head: every head is reviewed once (ids dedupe), wherever it came from.
    if (watch.pullRequests) triggers.push(...(await this.heads(repo, base)));
    // First poll: start from now, never replay history.
    if (since === undefined) return { triggers, cursor };
    if (watch.issues) triggers.push(...(await this.newIssues(repo, since, base)));
    const watchedPrs = new Set(watched.flatMap((w) => (w.prNumber !== undefined ? [w.prNumber] : [])));

    const comments = await this.pages<RawComment>(repo, `/repos/${repo}/issues/comments?sort=updated&direction=asc&since=${encodeURIComponent(since)}`);
    for (const c of comments) {
      if (this.own(c.user?.login) || fromBot(c.body) || !mentions(c.body, this.options.trigger)) continue;
      const number = Number(c.issue_url?.split("/").pop());
      if (!Number.isInteger(number)) continue;
      triggers.push({ ...base, id: `comment:${c.id}`, kind: "mention", number, isPr: c.html_url.includes("/pull/"), actor: c.user?.login ?? "", body: c.body ?? "", url: c.html_url, commentId: c.id, commentType: "issue" });
    }

    const reviewComments = await this.pages<RawComment>(repo, `/repos/${repo}/pulls/comments?sort=updated&direction=asc&since=${encodeURIComponent(since)}`);
    for (const c of reviewComments) {
      if (this.own(c.user?.login) || fromBot(c.body)) continue;
      const number = Number(c.pull_request_url?.split("/").pop());
      const addressed = mentions(c.body, this.options.trigger);
      if (!Number.isInteger(number) || (!addressed && !watchedPrs.has(number))) continue;
      triggers.push({ ...base, id: `review-comment:${c.id}`, kind: addressed ? "mention" : "review", number, isPr: true, actor: c.user?.login ?? "", body: c.body ?? "", url: c.html_url, commentId: c.id, commentType: "review" });
    }

    for (const pr of watchedPrs) {
      const reviews = (await this.request(repo, "GET", `/repos/${repo}/pulls/${pr}/reviews?per_page=100`)) as { id: number; state: string; body: string | null; user: { login: string } | null; submitted_at?: string; html_url: string }[];
      for (const r of reviews) {
        if (this.own(r.user?.login) || fromBot(r.body) || r.submitted_at === undefined || r.submitted_at < since) continue;
        if (r.state !== "CHANGES_REQUESTED" && !(r.state === "COMMENTED" && r.body)) continue;
        triggers.push({ ...base, id: `review:${r.id}`, kind: "review", number: pr, isPr: true, actor: r.user?.login ?? "", body: r.body ?? "", url: r.html_url });
      }
    }

    if (this.options.label !== "") {
      const labeled = await this.pages<{ number: number; pull_request?: unknown; html_url: string; body: string | null }>(repo, `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(this.options.label)}&since=${encodeURIComponent(since)}`, 2);
      for (const issue of labeled) {
        // The issue moved since the cursor; that its label did is what counts.
        const label = await this.labelEvent(repo, issue.number);
        if (label === undefined || label.at < Date.parse(since)) continue;
        triggers.push({ ...base, id: `labeled:${issue.number}:${label.id}`, kind: "labeled", number: issue.number, isPr: issue.pull_request !== undefined, actor: label.actor, url: issue.html_url, at: label.at });
      }
    }

    for (const w of watched) {
      if (w.prNumber === undefined || w.headSha === undefined) continue;
      const state = await this.checks(repo, w.headSha);
      // No CI at all is left to the engine's grace period, like CI still running.
      if (state === "pending" || state === "none") continue;
      triggers.push({ ...base, id: `checks:${w.prNumber}:${w.headSha}:${state}`, kind: state === "failure" ? "checks_failed" : "checks_passed", number: w.number, isPr: w.number === w.prNumber, actor: "", sha: w.headSha });
    }
    return { triggers, cursor };
  }

  async labelEvent(repo: string, number: number): Promise<{ id: number; actor: string; at: number } | undefined> {
    const events = await this.pages<{ id: number; event: string; label?: { name: string }; actor?: { login: string } | null; created_at: string }>(repo, `/repos/${repo}/issues/${number}/events`, 10);
    const last = events.filter((e) => e.event === "labeled" && e.label?.name === this.options.label).at(-1);
    return last === undefined ? undefined : { id: last.id, actor: last.actor?.login ?? "", at: Date.parse(last.created_at) };
  }

  async posted(repo: string, what: Written, marker: string): Promise<number | undefined> {
    // A clock that differs from GitHub's by a few minutes still finds it.
    const since = encodeURIComponent(new Date(Math.max(0, what.since - 10 * 60_000)).toISOString());
    const path = what.kind === "comment" ? `/repos/${repo}/issues/${what.number}/comments?since=${since}`
      : what.kind === "review" ? `/repos/${repo}/pulls/${what.number}/reviews`
      : `/repos/${repo}/issues?state=all&since=${since}`;
    const found = (await this.pages<{ id: number; number?: number; body: string | null }>(repo, path, 10)).find((item) => item.body?.includes(marker));
    return what.kind === "issue" ? found?.number : found?.id;
  }

  /** The last MAX_COMMENTS comments of a discussion of `count`, oldest first (GitHub pages them from the oldest). */
  private async latestComments(repo: string, number: number, count: number): Promise<RawComment[]> {
    const page = (n: number): Promise<RawComment[]> => this.request(repo, "GET", `/repos/${repo}/issues/${number}/comments?per_page=${MAX_COMMENTS}&page=${n}`) as Promise<RawComment[]>;
    const last = Math.max(1, Math.ceil(count / MAX_COMMENTS));
    const [before, latest] = await Promise.all([last > 1 ? page(last - 1) : [], page(last)]);
    return [...before, ...latest].slice(-MAX_COMMENTS);
  }

  /** Watched branches whose head commit has failed CI. */
  private async redBranches(repo: string, branches: readonly string[], base: Pick<Trigger, "source" | "repo" | "receivedAt">): Promise<Trigger[]> {
    const out: Trigger[] = [];
    for (const branch of branches) {
      let head: { sha: string; html_url: string; commit: { message: string; author: { name: string } | null } };
      try {
        head = (await this.request(repo, "GET", `/repos/${repo}/commits/${encodeURIComponent(branch)}`)) as typeof head;
      } catch (error) {
        if (error instanceof GitHubError && (error.status === 404 || error.status === 422)) continue; // the branch is gone
        throw error;
      }
      if ((await this.checks(repo, head.sha)) !== "failure") continue;
      const subject = head.commit.message.split("\n")[0] ?? "";
      out.push({ ...base, id: `branch-failed:${branch}:${head.sha}`, kind: "branch_failed", number: 0, isPr: false, actor: head.commit.author?.name ?? "", branch, sha: head.sha, url: head.html_url, body: `CI failed on \`${branch}\` at ${head.sha.slice(0, 7)} (${subject}).` });
    }
    return out;
  }

  /** Issues opened since the cursor by anyone but the bot. */
  private async newIssues(repo: string, since: string, base: Pick<Trigger, "source" | "repo" | "receivedAt">): Promise<Trigger[]> {
    const issues = await this.pages<{ number: number; created_at: string; pull_request?: unknown; html_url: string; title: string; body: string | null; user: { login: string } | null }>(repo, `/repos/${repo}/issues?state=open&sort=created&direction=asc&since=${encodeURIComponent(since)}`, 2);
    return issues
      .filter((i) => i.pull_request === undefined && i.created_at >= since && !this.own(i.user?.login) && !fromBot(i.body))
      .map((i) => ({ ...base, id: `opened:${i.number}`, kind: "opened" as const, number: i.number, isPr: false, actor: i.user?.login ?? "", url: i.html_url }));
  }

  /**
   * The head of every open, non-draft pull request, the bot's own fix
   * included: a review is a fresh read-only session, a second opinion that
   * never saw the fix being made.
   */
  private async heads(repo: string, base: Pick<Trigger, "source" | "repo" | "receivedAt">): Promise<Trigger[]> {
    const pulls = (await this.request(repo, "GET", `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=50`)) as { number: number; draft?: boolean; html_url: string; user: { login: string } | null; head: { sha: string } }[];
    return pulls
      .filter((p) => p.draft !== true)
      .map((p) => ({ ...base, id: `pushed:${p.number}:${p.head.sha}`, kind: "pushed" as const, number: p.number, isPr: true, actor: p.user?.login ?? "", sha: p.head.sha, url: p.html_url }));
  }

  async workflow(repo: string): Promise<string | undefined> {
    const branch = await this.defaultBranch(repo);
    try {
      const file = (await this.request(repo, "GET", `/repos/${repo}/contents/WORKFLOW.md?ref=${encodeURIComponent(branch)}`)) as { content?: string; encoding?: string };
      return file.content === undefined ? undefined : Buffer.from(file.content, (file.encoding as BufferEncoding | undefined) ?? "base64").toString("utf8");
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return undefined;
      throw error;
    }
  }

  async repositories(): Promise<string[]> {
    return this.options.auth.repositories();
  }

  async issue(repo: string, number: number): Promise<IssueSnapshot | undefined> {
    let raw: { number: number; title: string; body: string | null; html_url: string; state: "open" | "closed"; labels: ({ name: string } | string)[]; user: { login: string } | null; pull_request?: { merged_at: string | null }; comments?: number };
    try {
      raw = (await this.request(repo, "GET", `/repos/${repo}/issues/${number}`)) as typeof raw;
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return undefined;
      throw error;
    }
    const comments = await this.latestComments(repo, number, raw.comments ?? 0);
    const snapshot: IssueSnapshot = {
      repo,
      number,
      isPr: raw.pull_request !== undefined,
      title: raw.title,
      body: raw.body ?? "",
      url: raw.html_url,
      state: raw.state,
      merged: Boolean(raw.pull_request?.merged_at),
      labels: raw.labels.map((l) => (typeof l === "string" ? l : l.name)),
      author: raw.user?.login ?? "",
      comments: comments.map((c) => ({ author: c.user?.login ?? "", body: c.body ?? "", at: c.created_at })),
    };
    if (snapshot.isPr) {
      const pr = (await this.request(repo, "GET", `/repos/${repo}/pulls/${number}`)) as { head: { ref: string; sha: string; repo: { full_name: string } | null }; base: { ref: string } };
      snapshot.headRef = pr.head.ref;
      snapshot.headSha = pr.head.sha;
      snapshot.baseRef = pr.base.ref;
      snapshot.headPushable = pr.head.repo?.full_name === repo;
    }
    return snapshot;
  }

  /** All check runs of a commit: one that failed may be on any page. GitHub lists 1,000 at most. */
  private checkRuns<T>(repo: string, sha: string): Promise<T[]> {
    return this.pages<T>(repo, `/repos/${repo}/commits/${sha}/check-runs`, 10, (answer) => (answer as { check_runs: T[] }).check_runs);
  }

  async checks(repo: string, sha: string): Promise<ChecksState> {
    const runs = await this.checkRuns<{ status: string; conclusion: string | null }>(repo, sha);
    const status = (await this.request(repo, "GET", `/repos/${repo}/commits/${sha}/status`)) as { state: string; total_count: number };
    if (runs.some((r) => r.status === "completed" && r.conclusion !== null && FAILED_CONCLUSIONS.has(r.conclusion)) || (status.total_count > 0 && (status.state === "failure" || status.state === "error"))) return "failure";
    if (runs.some((r) => r.status !== "completed") || (status.total_count > 0 && status.state === "pending")) return "pending";
    if (runs.length === 0 && status.total_count === 0) return "none";
    return "success";
  }

  async ciFailures(repo: string, sha: string): Promise<CiFailure[]> {
    type Run = { id: number; name: string; status: string; conclusion: string | null; html_url: string; details_url?: string | null; app?: { slug?: string } | null; output?: { title?: string | null; summary?: string | null; text?: string | null } };
    const runs = await this.checkRuns<Run>(repo, sha);
    const failed = runs.filter((r) => r.status === "completed" && r.conclusion !== null && FAILED_CONCLUSIONS.has(r.conclusion));
    const out: CiFailure[] = [];
    for (const run of failed.slice(0, MAX_CI_FAILURES)) {
      const summary = [run.output?.title, run.output?.summary, run.output?.text].filter((s): s is string => typeof s === "string" && s.trim() !== "").join("\n").slice(0, 2_000);
      let log: string | undefined;
      const job = run.app?.slug === "github-actions" ? (/\/job\/(\d+)/.exec(run.details_url ?? "")?.[1] ?? String(run.id)) : undefined;
      if (job !== undefined) {
        try {
          log = cleanLog(await this.requestText(repo, `/repos/${repo}/actions/jobs/${job}/logs`));
        } catch {
          // Logs expire or need more permission; the check's name and summary still help.
        }
      }
      out.push({ name: run.name, conclusion: run.conclusion!, url: run.html_url, ...(summary !== "" && { summary }), ...(log !== undefined && { log }) });
    }
    const status = (await this.request(repo, "GET", `/repos/${repo}/commits/${sha}/status`)) as { statuses?: { context: string; state: string; description?: string | null; target_url?: string | null }[] };
    for (const s of status.statuses ?? []) {
      if (out.length >= MAX_CI_FAILURES) break;
      if (s.state !== "failure" && s.state !== "error") continue;
      out.push({ name: s.context, conclusion: s.state, url: s.target_url ?? "", ...(s.description && { summary: s.description }) });
    }
    return out;
  }

  async defaultBranch(repo: string): Promise<string> {
    const known = this.defaults.get(repo);
    if (known !== undefined) return known;
    const raw = (await this.request(repo, "GET", `/repos/${repo}`)) as { default_branch: string };
    this.defaults.set(repo, raw.default_branch);
    return raw.default_branch;
  }

  async canDirect(repo: string, login: string): Promise<boolean> {
    if (login === "") return false;
    const key = `${repo}:${login}`;
    const cached = this.permissions.get(key);
    if (cached !== undefined && this.now() - cached.at < 10 * 60_000) return cached.ok;
    let ok = false;
    try {
      const raw = (await this.request(repo, "GET", `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)) as { permission: string };
      ok = raw.permission === "admin" || raw.permission === "maintain" || raw.permission === "write";
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
    }
    this.permissions.set(key, { ok, at: this.now() });
    return ok;
  }

  async gitRemote(repo: string): Promise<GitRemote> {
    return { url: this.publicUrl(repo), token: await this.readAuth.token(repo) };
  }

  publicUrl(repo: string): string {
    return `${webOrigin(this.options.apiUrl)}/${repo}.git`;
  }
}
