/**
 * GitHub as a Tracker: REST reads for polling and reconciliation, and the
 * orchestrator's writes (reactions, comments, pull requests). The same
 * trigger ids come out of polling here and out of webhook.ts, so the two
 * channels dedupe each other in the engine's intake.
 */
import { fromBot, type Trigger } from "../../core/model.js";
import type { ChecksState, CiFailure, IssueSnapshot, Tracker, TrackerWriter } from "../types.js";
import type { GitHubAuth } from "./auth.js";

export interface GitHubTrackerOptions {
  apiUrl: string;
  auth: GitHubAuth;
  trigger: string;
  label: string;
  botLogin: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const MAX_CI_FAILURES = 4;
const MAX_LOG_CHARS = 2_000_000;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

/** A job log without ANSI colour codes or the per-line timestamps GitHub prefixes. */
export function cleanLog(raw: string): string {
  const text = raw.replace(ANSI, "").replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/gm, "");
  return text.length > MAX_LOG_CHARS ? text.slice(-MAX_LOG_CHARS) : text;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Does this comment body address the bot? (the trigger, e.g. `@tack`, as a whole word, any case.) */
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
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly permissions = new Map<string, { ok: boolean; at: number }>();
  private readonly defaults = new Map<string, string>();
  readonly writer: TrackerWriter;
  readonly identity: { name: string; email: string };

  constructor(private readonly options: GitHubTrackerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.identity = { name: options.botLogin, email: `${options.botLogin}@users.noreply.github.com` };
    this.writer = {
      react: async (repo, commentId, commentType, content) => {
        const path = commentType === "review" ? `/repos/${repo}/pulls/comments/${commentId}/reactions` : `/repos/${repo}/issues/comments/${commentId}/reactions`;
        await this.request(repo, "POST", path, { content });
      },
      comment: async (repo, number, body) => {
        await this.request(repo, "POST", `/repos/${repo}/issues/${number}/comments`, { body });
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

  async request(repo: string, method: string, path: string, body?: unknown): Promise<unknown> {
    const token = await this.options.auth.token(repo);
    const response = await this.fetchImpl(`${this.options.apiUrl}${path}`, {
      method,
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
    if (!response.ok) throw new GitHubError(response.status, `GitHub ${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
    return text === "" ? undefined : JSON.parse(text);
  }

  /** A plain-text endpoint (job logs redirect to blob storage; fetch drops the token on the cross-origin hop). */
  private async requestText(repo: string, path: string): Promise<string> {
    const token = await this.options.auth.token(repo);
    const response = await this.fetchImpl(`${this.options.apiUrl}${path}`, { headers: { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tack-superagent" } });
    const text = await response.text();
    if (!response.ok) throw new GitHubError(response.status, `GitHub GET ${path}: ${response.status} ${text.slice(0, 300)}`);
    return text;
  }

  private async pages<T>(repo: string, path: string, max = 5): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= max; page++) {
      const batch = (await this.request(repo, "GET", `${path}${sep}per_page=100&page=${page}`)) as T[];
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  private own(login: string | undefined): boolean {
    return login !== undefined && login.toLowerCase() === this.options.botLogin.toLowerCase();
  }

  async poll(repo: string, since: string | undefined, watched: { number: number; prNumber?: number; headSha?: string }[]): Promise<{ triggers: Trigger[]; cursor: string }> {
    const startedAt = this.now();
    // Overlap the window a little; ids dedupe anything seen twice.
    const cursor = new Date(startedAt - 10_000).toISOString();
    // First poll: start from now, never replay history.
    if (since === undefined) return { triggers: [], cursor };
    const triggers: Trigger[] = [];
    const base = { source: "poll" as const, repo, receivedAt: startedAt };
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
        const events = (await this.request(repo, "GET", `/repos/${repo}/issues/${issue.number}/events?per_page=100`)) as { event: string; label?: { name: string }; actor?: { login: string } }[];
        const last = events.filter((e) => e.event === "labeled" && e.label?.name === this.options.label).pop();
        triggers.push({ ...base, id: `labeled:${issue.number}`, kind: "labeled", number: issue.number, isPr: issue.pull_request !== undefined, actor: last?.actor?.login ?? "", url: issue.html_url });
      }
    }

    for (const w of watched) {
      if (w.prNumber === undefined || w.headSha === undefined) continue;
      const state = await this.checks(repo, w.headSha);
      if (state === "pending") continue;
      triggers.push({ ...base, id: `checks:${w.prNumber}:${w.headSha}:${state}`, kind: state === "failure" ? "checks_failed" : "checks_passed", number: w.number, isPr: w.number === w.prNumber, actor: "", sha: w.headSha });
    }
    return { triggers, cursor };
  }

  async issue(repo: string, number: number): Promise<IssueSnapshot | undefined> {
    let raw: { number: number; title: string; body: string | null; html_url: string; state: "open" | "closed"; labels: ({ name: string } | string)[]; user: { login: string } | null; pull_request?: { merged_at: string | null } };
    try {
      raw = (await this.request(repo, "GET", `/repos/${repo}/issues/${number}`)) as typeof raw;
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return undefined;
      throw error;
    }
    const comments = (await this.request(repo, "GET", `/repos/${repo}/issues/${number}/comments?per_page=30`)) as RawComment[];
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

  async checks(repo: string, sha: string): Promise<ChecksState> {
    const runs = (await this.request(repo, "GET", `/repos/${repo}/commits/${sha}/check-runs?per_page=100`)) as { check_runs: { status: string; conclusion: string | null }[] };
    const status = (await this.request(repo, "GET", `/repos/${repo}/commits/${sha}/status`)) as { state: string; total_count: number };
    if (runs.check_runs.some((r) => r.status === "completed" && r.conclusion !== null && FAILED_CONCLUSIONS.has(r.conclusion)) || (status.total_count > 0 && (status.state === "failure" || status.state === "error"))) return "failure";
    if (runs.check_runs.some((r) => r.status !== "completed") || (status.total_count > 0 && status.state === "pending")) return "pending";
    // No CI at all reads as pending: the engine moves on after its own grace period.
    if (runs.check_runs.length === 0 && status.total_count === 0) return "pending";
    return "success";
  }

  async ciFailures(repo: string, sha: string): Promise<CiFailure[]> {
    type Run = { id: number; name: string; status: string; conclusion: string | null; html_url: string; details_url?: string | null; app?: { slug?: string } | null; output?: { title?: string | null; summary?: string | null; text?: string | null } };
    const runs = (await this.request(repo, "GET", `/repos/${repo}/commits/${sha}/check-runs?per_page=100`)) as { check_runs: Run[] };
    const failed = runs.check_runs.filter((r) => r.status === "completed" && r.conclusion !== null && FAILED_CONCLUSIONS.has(r.conclusion));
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

  async gitUrl(repo: string): Promise<string> {
    const token = await this.options.auth.token(repo);
    const origin = new URL(webOrigin(this.options.apiUrl));
    return `${origin.protocol}//x-access-token:${encodeURIComponent(token)}@${origin.host}/${repo}.git`;
  }

  publicUrl(repo: string): string {
    return `${webOrigin(this.options.apiUrl)}/${repo}.git`;
  }
}
