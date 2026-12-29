/**
 * GitHub as a Tracker: REST reads for polling and reconciliation, and the
 * bot's words (reactions, comments, reviews). The same
 * trigger ids come out of polling here and out of webhook.ts, so the two
 * channels dedupe each other in the engine's intake.
 */
import { fromBot, type Trigger } from "../../core/model.js";
import { UnconfirmedWrite, type IssueSnapshot, type Tracker, type TrackerWriter, type Written } from "../types.js";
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
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** A request GitHub never answers is over by then; it counts as an outage. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How much of a discussion a task is given: its latest comments. */
const MAX_COMMENTS = 30;

/** Does this comment body address the bot? (the trigger, e.g. `@mokoton`, as a whole word, any case.) */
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

  constructor(private readonly options: GitHubTrackerOptions) {
    if (!(options.auth instanceof AppAuth)) throw new Error("Rein writes require GitHub App authentication");
    this.readAuth = options.readAuth ?? options.auth;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.writer = {
      react: async (repo, commentId, commentType, content) => {
        const path = commentType === "review" ? `/repos/${repo}/pulls/comments/${commentId}/reactions` : `/repos/${repo}/issues/comments/${commentId}/reactions`;
        await this.postAsBot(repo, path, { content });
      },
      comment: async (repo, number, body) => {
        await this.postAsBot(repo, `/repos/${repo}/issues/${number}/comments`, { body });
      },
      review: async (repo, number, spec) => {
        const review = await this.postAsBot(repo, `/repos/${repo}/pulls/${number}/reviews`, {
          body: spec.body,
          event: "COMMENT",
          commit_id: spec.commitId,
        });
        if (!review.html_url || review.commit_id !== spec.commitId)
          throw new UnconfirmedWrite(`GitHub did not confirm the review URL and commit for ${repo}#${number}. Check the PR before retrying.`);
      },
    };
  }

  private async postAsBot(repo: string, path: string, body: unknown) {
    const receipt = (await this.request(repo, "POST", path, body)) as {
      id: number; user: { login: string; type: string }; html_url?: string; commit_id?: string;
    } | undefined;
    if (!receipt || !Number.isSafeInteger(receipt.id) || receipt.id < 1 ||
        receipt.user?.type !== "Bot" || !this.own(receipt.user.login)) {
      throw new UnconfirmedWrite(`GitHub did not confirm ${this.options.auth.botLogin} as the author at ${path}. Check GitHub before retrying.`);
    }
    return receipt;
  }

  async request(repo: string, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const token = await (method === "GET" ? this.readAuth : this.options.auth).token(repo);
    const response = await this.fetchImpl(`${this.options.apiUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "tack-rein",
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

  /** A list in full, up to `max` pages. */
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
    return typeof login === "string" && login.toLowerCase() === this.options.auth.botLogin.toLowerCase();
  }

  async poll(repo: string, since: string | undefined, watch: Watch): Promise<{ triggers: Trigger[]; cursor: string }> {
    const startedAt = this.now();
    // Overlap the window a little; ids dedupe anything seen twice.
    const cursor = new Date(startedAt - 10_000).toISOString();
    const base = { source: "poll" as const, repo, receivedAt: startedAt };
    // Every head is reviewed once (ids dedupe), wherever it came from: the first poll reads them too.
    const triggers: Trigger[] = watch.pullRequests ? await this.heads(repo, base) : [];
    // First poll: start from now, never replay history.
    if (since === undefined) return { triggers, cursor };
    if (watch.issues) triggers.push(...(await this.newIssues(repo, since, base)));

    const comments = await this.pages<RawComment>(repo, `/repos/${repo}/issues/comments?sort=updated&direction=asc&since=${encodeURIComponent(since)}`);
    for (const c of comments) {
      if (this.own(c.user?.login) || fromBot(c.body) || !mentions(c.body, this.options.trigger)) continue;
      const number = Number(c.issue_url?.split("/").pop());
      if (!Number.isInteger(number)) continue;
      triggers.push({ ...base, id: `comment:${c.id}`, kind: "mention", number, isPr: c.html_url.includes("/pull/"), actor: c.user?.login ?? "", body: c.body ?? "", url: c.html_url, commentId: c.id, commentType: "issue" });
    }

    const reviewComments = await this.pages<RawComment>(repo, `/repos/${repo}/pulls/comments?sort=updated&direction=asc&since=${encodeURIComponent(since)}`);
    for (const c of reviewComments) {
      if (this.own(c.user?.login) || fromBot(c.body) || !mentions(c.body, this.options.trigger)) continue;
      const number = Number(c.pull_request_url?.split("/").pop());
      if (!Number.isInteger(number)) continue;
      triggers.push({ ...base, id: `review-comment:${c.id}`, kind: "mention", number, isPr: true, actor: c.user?.login ?? "", body: c.body ?? "", url: c.html_url, commentId: c.id, commentType: "review" });
    }
    return { triggers, cursor };
  }

  async posted(repo: string, what: Written, marker: string): Promise<boolean> {
    // A clock that differs from GitHub's by a few minutes still finds it.
    const since = encodeURIComponent(new Date(Math.max(0, what.since - 10 * 60_000)).toISOString());
    const path = what.kind === "comment" ? `/repos/${repo}/issues/${what.number}/comments?since=${since}` : `/repos/${repo}/pulls/${what.number}/reviews`;
    return (await this.pages<{ body: string | null }>(repo, path, 10)).some((item) => item.body?.includes(marker));
  }

  /** The last MAX_COMMENTS comments of a discussion of `count`, oldest first (GitHub pages them from the oldest). */
  private async latestComments(repo: string, number: number, count: number): Promise<RawComment[]> {
    const page = (n: number): Promise<RawComment[]> => this.request(repo, "GET", `/repos/${repo}/issues/${number}/comments?per_page=${MAX_COMMENTS}&page=${n}`) as Promise<RawComment[]>;
    const last = Math.max(1, Math.ceil(count / MAX_COMMENTS));
    const [before, latest] = await Promise.all([last > 1 ? page(last - 1) : [], page(last)]);
    return [...before, ...latest].slice(-MAX_COMMENTS);
  }

  /** Issues opened since the cursor by anyone but the bot. */
  private async newIssues(repo: string, since: string, base: Pick<Trigger, "source" | "repo" | "receivedAt">): Promise<Trigger[]> {
    const issues = await this.pages<{ number: number; created_at: string; pull_request?: unknown; html_url: string; title: string; body: string | null; user: { login: string } | null }>(repo, `/repos/${repo}/issues?state=open&sort=created&direction=asc&since=${encodeURIComponent(since)}`, 2);
    return issues
      .filter((i) => i.pull_request === undefined && i.created_at >= since && !this.own(i.user?.login) && !fromBot(i.body))
      .map((i) => ({ ...base, id: `opened:${i.number}`, kind: "opened" as const, number: i.number, isPr: false, actor: i.user?.login ?? "", url: i.html_url }));
  }

  /** The head of every open, non-draft pull request. */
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
    let raw: { number: number; title: string; body: string | null; html_url: string; state: "open" | "closed"; user: { login: string } | null; pull_request?: { merged_at: string | null }; comments?: number };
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
      author: raw.user?.login ?? "",
      comments: comments.map((c) => ({ author: c.user?.login ?? "", body: c.body ?? "", at: c.created_at })),
    };
    if (snapshot.isPr) {
      const pr = (await this.request(repo, "GET", `/repos/${repo}/pulls/${number}`)) as { head: { sha: string }; base: { ref: string } };
      snapshot.headSha = pr.head.sha;
      snapshot.baseRef = pr.base.ref;
    }
    return snapshot;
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
    return { url: `${webOrigin(this.options.apiUrl)}/${repo}.git`, token: await this.readAuth.token(repo) };
  }
}
