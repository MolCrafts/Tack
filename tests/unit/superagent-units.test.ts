import { createHmac, generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { parseConfig } from "../../packages/superagent/src/config.ts";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { failureBackoffMs } from "../../packages/superagent/src/core/model.ts";
import { excerpt } from "../../packages/superagent/src/core/ci.ts";
import { isTransient, UnconfirmedWrite } from "../../packages/superagent/src/tracker/types.ts";
import { appJwt, AppAuth } from "../../packages/superagent/src/tracker/github/auth.ts";
import { GitHubTracker, mentions, webOrigin } from "../../packages/superagent/src/tracker/github/tracker.ts";
import { toTriggers, verifySignature, webhookHandler } from "../../packages/superagent/src/tracker/github/webhook.ts";
import { CodexDriver } from "../../packages/superagent/src/worker/codex.ts";
import { ClaudeDriver } from "../../packages/superagent/src/worker/claude.ts";
import { DEFAULT_TEMPLATE, NO_WATCH, parseResult, parseWorkflow, renderPrompt } from "../../packages/superagent/src/workflow.ts";
import { Workspaces } from "../../packages/superagent/src/workspace/workspaces.ts";
import type { WorkerEvent } from "../../packages/superagent/src/worker/types.ts";

const OPTS = { trigger: "@tack", label: "tack", botLogin: "tack[bot]", repos: ["acme/demo"] };
const repository = { full_name: "acme/demo" };

describe("mentions", () => {
  it("matches the trigger as a word, any case, not inside emails or longer names", () => {
    expect(mentions("@tack fix it", "@tack")).toBe(true);
    expect(mentions("hey @Tack: please", "@tack")).toBe(true);
    expect(mentions("cc @tackly", "@tack")).toBe(false);
    expect(mentions("mail bob@tack.com", "@tack")).toBe(false);
    expect(mentions("@tack-bot", "@tack")).toBe(false);
    expect(mentions(null, "@tack")).toBe(false);
  });
});

describe("webhook", () => {
  it("verifies the HMAC signature in constant time", () => {
    const body = Buffer.from('{"a":1}');
    const sig = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
    expect(verifySignature("s3cret", body, sig)).toBe(true);
    expect(verifySignature("other", body, sig)).toBe(false);
    expect(verifySignature("s3cret", body, undefined)).toBe(false);
    expect(verifySignature("s3cret", body, "sha256=00")).toBe(false);
  });

  it("maps deliveries to the same ids polling produces", () => {
    const comment = { id: 7, body: "@tack go", html_url: "https://github.com/acme/demo/issues/3#c7" };
    expect(toTriggers("issue_comment", { action: "created", repository, sender: { login: "alice" }, issue: { number: 3 }, comment }, OPTS)).toMatchObject([{ id: "comment:7", kind: "mention", number: 3, isPr: false, actor: "alice", commentId: 7 }]);
    expect(toTriggers("issue_comment", { action: "created", repository, sender: { login: "tack[bot]" }, issue: { number: 3 }, comment }, OPTS)).toEqual([]);
    expect(toTriggers("issue_comment", { action: "created", repository, sender: { login: "alice" }, issue: { number: 3 }, comment: { ...comment, body: "@tack ok\n<!-- tack-superagent -->" } }, OPTS)).toEqual([]);
    expect(toTriggers("issue_comment", { action: "created", repository: { full_name: "x/y" }, sender: { login: "a" }, issue: { number: 3 }, comment }, OPTS)).toEqual([]);
    expect(toTriggers("issues", { action: "labeled", repository, sender: { login: "alice" }, label: { name: "tack" }, issue: { number: 4 } }, OPTS)).toMatchObject([{ id: "labeled:4", kind: "labeled" }]);
    expect(toTriggers("pull_request", { action: "closed", repository, sender: { login: "alice" }, pull_request: { number: 9, merged: true, closed_at: "t" } }, OPTS)).toMatchObject([{ kind: "merged", number: 9 }]);
    expect(toTriggers("pull_request_review", { action: "submitted", repository, sender: { login: "bob" }, pull_request: { number: 9 }, review: { id: 5, state: "changes_requested", body: "nope" } }, OPTS)).toMatchObject([{ id: "review:5", kind: "review" }]);
    expect(toTriggers("pull_request_review", { action: "submitted", repository, sender: { login: "bob" }, pull_request: { number: 9 }, review: { id: 6, state: "approved", body: "" } }, OPTS)).toEqual([]);
    expect(toTriggers("check_suite", { action: "completed", repository, sender: { login: "github-actions[bot]" }, check_suite: { conclusion: "failure", head_sha: "abc", pull_requests: [{ number: 9 }] } }, OPTS)).toMatchObject([{ id: "checks:9:abc:failure", kind: "checks_failed", sha: "abc" }]);
  });

  it("serves a node:http route that rejects bad signatures and hands accepted triggers over", async () => {
    const received: unknown[] = [];
    const handler = webhookHandler({ secret: async () => "s3cret", options: () => OPTS, intake: (t) => received.push(...t), log: () => {} });
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    const body = JSON.stringify({ action: "created", repository, sender: { login: "alice" }, issue: { number: 3 }, comment: { id: 8, body: "@tack hi", html_url: "u" } });
    const sig = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
    const bad = await fetch(url, { method: "POST", body, headers: { "x-github-event": "issue_comment", "x-hub-signature-256": "sha256=bad" } });
    const good = await fetch(url, { method: "POST", body, headers: { "x-github-event": "issue_comment", "x-hub-signature-256": sig } });
    server.close();
    expect(bad.status).toBe(401);
    expect(good.status).toBe(202);
    expect(received).toMatchObject([{ id: "comment:8" }]);
  });
});

describe("GitHub tracker", () => {
  function fakeApi(routes: Record<string, unknown>) {
    const seen: string[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const key = `${init?.method ?? "GET"} ${url.pathname}`;
      seen.push(`${key}${url.search}`);
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== "Bearer tok") return new Response("unauthorized", { status: 401 });
      if (!(key in routes)) return new Response("not found", { status: 404 });
      const route = routes[key];
      const value: unknown = typeof route === "function" ? (route as (page: number) => unknown)(Number(url.searchParams.get("page") ?? 1)) : route;
      return typeof value === "string" ? new Response(value) : Response.json(value);
    }) as typeof fetch;
    return { impl, seen };
  }

  const tracker = (routes: Record<string, unknown>) => {
    const api = fakeApi(routes);
    const apiUrl = "https://api.github.com";
    const auth = new AppAuth(apiUrl, async () => undefined, OPTS.botLogin, api.impl);
    const t = new GitHubTracker({ apiUrl, auth, readAuth: { kind: "token", token: async () => "tok" }, trigger: OPTS.trigger, label: OPTS.label, fetchImpl: api.impl, now: () => Date.parse("2026-12-09T12:00:00Z") });
    return { t, seen: api.seen };
  };

  it("starts from now on the first poll, then reports mentions, review feedback, labels and CI", async () => {
    const routes = {
      "GET /repos/acme/demo/issues/comments": [
        { id: 1, body: "@tack do X", user: { login: "alice" }, html_url: "https://github.com/acme/demo/issues/5#c1", issue_url: "https://api.github.com/repos/acme/demo/issues/5", created_at: "", updated_at: "" },
        { id: 2, body: "@tack done", user: { login: "tack[bot]" }, html_url: "x", issue_url: ".../5", created_at: "", updated_at: "" },
        { id: 30, body: "@tack said: done\n<!-- tack-superagent -->", user: { login: "alice" }, html_url: "x", issue_url: ".../5", created_at: "", updated_at: "" },
        { id: 3, body: "unrelated", user: { login: "bob" }, html_url: "x", issue_url: ".../5", created_at: "", updated_at: "" },
      ],
      "GET /repos/acme/demo/pulls/comments": [{ id: 4, body: "rename this", user: { login: "bob" }, html_url: "https://github.com/acme/demo/pull/9#r4", pull_request_url: ".../pulls/9", created_at: "", updated_at: "" }],
      "GET /repos/acme/demo/pulls/9/reviews": [{ id: 10, state: "CHANGES_REQUESTED", body: "fix", user: { login: "bob" }, submitted_at: "2026-12-09T11:59:00Z", html_url: "r" }],
      "GET /repos/acme/demo/issues": [{ number: 6, html_url: "i6", body: "" }],
      "GET /repos/acme/demo/issues/6/events": [{ id: 61, event: "labeled", label: { name: "tack" }, actor: { login: "carol" }, created_at: "2026-12-09T11:30:00Z" }],
      "GET /repos/acme/demo/commits/abc/check-runs": { check_runs: [{ status: "completed", conclusion: "failure" }] },
      "GET /repos/acme/demo/commits/abc/status": { state: "success", total_count: 0 },
    };
    const { t } = tracker(routes);
    expect((await t.poll("acme/demo", undefined, [], NO_WATCH)).triggers).toEqual([]);
    const { triggers, cursor } = await t.poll("acme/demo", "2026-12-09T11:00:00Z", [{ number: 5, prNumber: 9, headSha: "abc" }], NO_WATCH);
    expect(cursor).toBe("2026-12-09T11:59:50.000Z");
    expect(triggers.map((x) => [x.id, x.kind, x.number, x.actor])).toEqual([
      ["comment:1", "mention", 5, "alice"],
      ["review-comment:4", "review", 9, "bob"],
      ["review:10", "review", 9, "bob"],
      ["labeled:6:61", "labeled", 6, "carol"],
      ["checks:9:abc:failure", "checks_failed", 5, ""],
    ]);
  });

  it("reports what a repository watches: red branches and every open pull request's head from the first poll on, then new issues", async () => {
    const red = { sha: "bad1234567", html_url: "https://github.com/acme/demo/commit/bad1234567", commit: { message: "Bump tokio\n\nbody", author: { name: "Dana" } } };
    const { t } = tracker({
      "GET /repos/acme/demo/commits/master": red,
      "GET /repos/acme/demo/commits/release": { ...red, sha: "good123" },
      "GET /repos/acme/demo/commits/bad1234567/check-runs": { check_runs: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure" }] },
      "GET /repos/acme/demo/commits/bad1234567/status": { state: "success", total_count: 0 },
      "GET /repos/acme/demo/commits/good123/check-runs": { check_runs: [{ status: "completed", conclusion: "success" }] },
      "GET /repos/acme/demo/commits/good123/status": { state: "success", total_count: 0 },
      // Comments, review comments and labels are empty here; the issue list answers both the label and the new-issue reads.
      "GET /repos/acme/demo/issues/comments": [],
      "GET /repos/acme/demo/pulls/comments": [],
      "GET /repos/acme/demo/issues": [
        { number: 20, created_at: "2026-12-09T11:30:00Z", html_url: "i20", title: "Crash", body: "it crashes", user: { login: "erin" } },
        { number: 21, created_at: "2026-12-09T10:00:00Z", html_url: "i21", title: "Old, just commented", body: "", user: { login: "erin" } },
        { number: 22, created_at: "2026-12-09T11:40:00Z", html_url: "i22", title: "CI failed", body: "x\n<!-- tack-superagent -->", user: { login: "tack[bot]" } },
        { number: 23, created_at: "2026-12-09T11:41:00Z", html_url: "p23", title: "A pull request", body: "", user: { login: "erin" }, pull_request: {} },
      ],
      "GET /repos/acme/demo/issues/20/events": [],
      "GET /repos/acme/demo/issues/21/events": [],
      "GET /repos/acme/demo/issues/22/events": [],
      "GET /repos/acme/demo/issues/23/events": [],
      "GET /repos/acme/demo/pulls": [
        { number: 30, updated_at: "2026-12-09T11:50:00Z", html_url: "p30", user: { login: "frank" }, head: { sha: "h30", ref: "feature", repo: { full_name: "frank/demo" } } },
        { number: 31, updated_at: "2026-12-09T11:50:00Z", html_url: "p31", draft: true, user: { login: "frank" }, head: { sha: "h31", ref: "wip", repo: { full_name: "acme/demo" } } },
        { number: 32, updated_at: "2026-12-09T11:50:00Z", html_url: "p32", user: { login: "dana" }, head: { sha: "h32", ref: "tack/7-fix", repo: { full_name: "acme/demo" } } },
        { number: 33, updated_at: "2026-12-09T09:00:00Z", html_url: "p33", user: { login: "dana" }, head: { sha: "h33", ref: "stale", repo: { full_name: "acme/demo" } } },
      ],
    });
    const watch = { issues: true, pullRequests: true, ci: ["master", "release"] };
    const first = await t.poll("acme/demo", undefined, [], watch);
    // Red branches and open heads are state, read from the first poll on.
    expect(first.triggers.map((x) => [x.id, x.kind, x.number])).toEqual([["branch-failed:master:bad1234567", "branch_failed", 0], ["pushed:30:h30", "pushed", 30], ["pushed:32:h32", "pushed", 32], ["pushed:33:h33", "pushed", 33]]);
    expect(first.triggers[0]!.body).toContain("Bump tokio");
    const later = await t.poll("acme/demo", "2026-12-09T11:00:00Z", [], watch);
    // Issue 21 is old, 22 is the bot's own, 23 is a pull request; 31 is a draft. 32 (the bot's own fix) and 33 (not moved lately) are reviewed too.
    expect(later.triggers.filter((x) => x.kind !== "labeled").map((x) => [x.id, x.kind, x.number, x.isPr])).toEqual([
      ["branch-failed:master:bad1234567", "branch_failed", 0, false],
      ["pushed:30:h30", "pushed", 30, true],
      ["pushed:32:h32", "pushed", 32, true],
      ["pushed:33:h33", "pushed", 33, true],
      ["opened:20", "opened", 20, false],
    ]);
    // Nothing watched: none of those reads happen.
    const quiet = await t.poll("acme/demo", "2026-12-09T11:00:00Z", [], NO_WATCH);
    expect(quiet.triggers.map((x) => x.kind)).not.toContain("opened");
    expect(quiet.triggers.map((x) => x.kind)).not.toContain("branch_failed");
  });

  it("checks write permission, reads checks and keeps the token out of git URLs", async () => {
    const { t } = tracker({
      "GET /repos/acme/demo/collaborators/alice/permission": { permission: "write" },
      "GET /repos/acme/demo/collaborators/eve/permission": { permission: "read" },
      "GET /repos/acme/demo/commits/s1/check-runs": { check_runs: [{ status: "completed", conclusion: "success" }] },
      "GET /repos/acme/demo/commits/s1/status": { state: "pending", total_count: 0 },
      "GET /repos/acme/demo/commits/s2/check-runs": { check_runs: [] },
      "GET /repos/acme/demo/commits/s2/status": { state: "pending", total_count: 0 },
    });
    expect(await t.canDirect("acme/demo", "alice")).toBe(true);
    expect(await t.canDirect("acme/demo", "eve")).toBe(false);
    expect(await t.canDirect("acme/demo", "nobody")).toBe(false); // 404
    expect(await t.checks("acme/demo", "s1")).toBe("success");
    expect(await t.checks("acme/demo", "s2")).toBe("none"); // no check runs and no statuses: the repository runs no CI on it
    expect(await t.gitRemote("acme/demo")).toEqual({ url: "https://github.com/acme/demo.git", token: "tok" });
    expect(t.publicUrl("acme/demo")).toBe("https://github.com/acme/demo.git");
    expect(webOrigin("https://ghe.corp/api/v3")).toBe("https://ghe.corp");
  });

  it("finds a failed check beyond the first hundred", async () => {
    const passed = Array.from({ length: 100 }, () => ({ status: "completed", conclusion: "success" }));
    const { t } = tracker({
      "GET /repos/acme/demo/commits/s4/check-runs": (page: number) => ({ check_runs: page === 1 ? passed : [{ status: "completed", conclusion: "failure" }] }),
      "GET /repos/acme/demo/commits/s4/status": { state: "pending", total_count: 0 },
    });
    expect(await t.checks("acme/demo", "s4")).toBe("failure");
  });

  it("collects failed checks with cleaned Actions logs and failed commit statuses", async () => {
    const esc = String.fromCharCode(27);
    const { t } = tracker({
      "GET /repos/acme/demo/commits/s3/check-runs": {
        check_runs: [
          { id: 1, name: "lint", status: "completed", conclusion: "success", html_url: "h1", app: { slug: "github-actions" } },
          { id: 2, name: "test / native", status: "completed", conclusion: "failure", html_url: "h2", details_url: "https://github.com/acme/demo/actions/runs/9/job/77", app: { slug: "github-actions" }, output: { title: "1 failed", summary: null } },
          { id: 3, name: "codecov", status: "completed", conclusion: "failure", html_url: "h3", app: { slug: "codecov" }, output: { title: "coverage dropped" } },
        ],
      },
      "GET /repos/acme/demo/actions/jobs/77/logs": `2026-12-10T10:00:00.1234567Z ${esc}[36;1mrun tests${esc}[0m\n2026-12-10T10:00:01.0000000Z 1 tests failed out of 9\n`,
      "GET /repos/acme/demo/commits/s3/status": { statuses: [{ context: "ci/legacy", state: "error", description: "boom", target_url: "h4" }, { context: "ok", state: "success" }] },
    });
    expect(await t.ciFailures("acme/demo", "s3")).toEqual([
      { name: "test / native", conclusion: "failure", url: "h2", summary: "1 failed", log: "run tests\n1 tests failed out of 9\n" },
      { name: "codecov", conclusion: "failure", url: "h3", summary: "coverage dropped" },
      { name: "ci/legacy", conclusion: "error", url: "h4", summary: "boom" },
    ]);
  });

  it("reuses an open pull request for the branch", async () => {
    const { t, seen } = tracker({ "GET /repos/acme/demo/pulls": [{ number: 42 }] });
    expect(await t.writer.pullRequest("acme/demo", { head: "tack/1-x", base: "main", title: "t", body: "b" })).toBe(42);
    expect(seen[0]).toContain("head=acme%3Atack%2F1-x");
  });

  it("never falls back to a development token for comments, reactions or reviews when the App is unavailable", async () => {
    const { t, seen } = tracker({});
    await expect(t.writer.comment("acme/demo", 3, "reply")).rejects.toThrow(/github.privateKeyFile/);
    await expect(t.writer.react("acme/demo", 3, "issue", "eyes")).rejects.toThrow(/github.privateKeyFile/);
    await expect(t.writer.review("acme/demo", 3, { body: "review" })).rejects.toThrow(/github.privateKeyFile/);
    expect(seen).toEqual([]);
  });
});

describe("GitHub App auth", () => {
  it("signs an RS256 JWT and caches installation tokens", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const jwt = appJwt("123", pem, 1_700_000_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toMatchObject({ iss: "123", iat: 1_699_999_940, exp: 1_700_000_480 });
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);

    let minted = 0;
    const impl = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path === "/repos/acme/demo/installation") return Response.json({ id: 77, app_slug: "tack-bot" });
      if (path === "/app/installations/77/access_tokens") return Response.json({ token: `inst-${++minted}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const auth = new AppAuth("https://api.github.com", async (n) => (n === "appId" ? "123" : pem.replaceAll("\n", "\\n")), "tack-bot[bot]", impl);
    expect(await auth.token("acme/demo")).toBe("inst-1");
    expect(await auth.token("acme/demo")).toBe("inst-1");
  });

  it("verifies the installation login before minting, including when discovering repositories", async () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const paths: string[] = [];
    const auth = new AppAuth("https://api.github.com", async (n) => n === "appId" ? "123" : pem, "tack-bot[bot]", async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      const wrong = { id: 77, app_slug: "other" };
      return Response.json(path === "/app/installations" ? [wrong] : wrong);
    });
    await expect(auth.token("acme/demo")).rejects.toThrow(/installation for tack-bot/);
    await expect(auth.repositories()).rejects.toThrow(/installation for tack-bot/);
    expect(paths).toEqual(["/repos/acme/demo/installation", "/app/installations"]);
  });

  it("posts discussions as the installed App and verifies the bot and reviewed commit on every receipt", async () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const apiUrl = "https://api.github.com";
    const repo = "acme/demo";
    const login = "tack-bot[bot]";
    const bot = { login, type: "Bot" };
    const sha = "a".repeat(40);
    const url = "https://github.com/acme/demo/pull/3#pullrequestreview-41";
    const writes: unknown[] = [];
    let user = bot;
    let commit = sha;
    const impl: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const authorization = new Headers(init?.headers).get("authorization");
      if (path === "/repos/acme/demo/installation") {
        expect(authorization).toMatch(/^Bearer ey/);
        return Response.json({ id: 77, app_slug: "tack-bot" });
      }
      if (path === "/app/installations/77/access_tokens") {
        expect(authorization).toMatch(/^Bearer ey/);
        return Response.json({ token: "installation", expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      expect(authorization).toBe("Bearer installation");
      expect(init?.method).toBe("POST");
      writes.push([path, JSON.parse(String(init?.body))]);
      return Response.json({ id: 41, html_url: url, user, commit_id: commit });
    };
    const auth = new AppAuth(apiUrl, async (n) => n === "appId" ? "123" : pem, login, impl);
    const readAuth = { kind: "token" as const, token: async () => "personal" };
    const { writer } = new GitHubTracker({ apiUrl, auth, readAuth, trigger: "@tack-bot", label: "tack", fetchImpl: impl });
    await writer.comment(repo, 3, "answer");
    await writer.react(repo, 4, "issue", "eyes");
    const review = { body: "verified", commitId: sha };
    expect(await writer.review(repo, 3, review)).toEqual({ id: 41, url, author: login });
    expect(writes).toEqual([
      ["/repos/acme/demo/issues/3/comments", { body: "answer" }],
      ["/repos/acme/demo/issues/comments/4/reactions", { content: "eyes" }],
      ["/repos/acme/demo/pulls/3/reviews", { body: "verified", event: "COMMENT", commit_id: sha }],
    ]);
    user = { login, type: "User" };
    await expect(writer.comment(repo, 3, "answer")).rejects.toThrow(UnconfirmedWrite);
    user = { login: "other[bot]", type: "Bot" };
    await expect(writer.review(repo, 3, review)).rejects.toThrow(UnconfirmedWrite);
    user = bot;
    commit = "b".repeat(40);
    await expect(writer.review(repo, 3, review)).rejects.toThrow(/commit/);
  });
});

describe("WORKFLOW.md", () => {
  it("parses front matter with defaults and rejects bad drivers", () => {
    const w = parseWorkflow("---\nagent:\n  driver: claude\n  max_turns: 4\ncodex:\n  network_access: true\nhooks:\n  before_run: make deps\n---\nHello {{ repo }}");
    expect(w).toMatchObject({ driver: "claude", maxTurns: 4, codex: { networkAccess: true }, hooks: { before_run: "make deps", timeout_ms: 60_000 }, template: "Hello {{ repo }}", source: "repo" });
    expect(parseWorkflow(undefined)).toMatchObject({ template: DEFAULT_TEMPLATE, source: "default" });
    expect(() => parseWorkflow("---\nagent:\n  driver: gpt\n---\n")).toThrow(/driver/);
    expect(parseWorkflow(undefined).watch).toEqual(NO_WATCH);
    expect(parseWorkflow("---\nwatch:\n  issues: true\n  pull_requests: false\n  ci: [master, master, release]\n---\n").watch).toEqual({ issues: true, pullRequests: false, ci: ["master", "release"] });
    expect(parseWorkflow("---\nwatch:\n  ci: master\n---\n").watch).toEqual({ issues: false, pullRequests: false, ci: ["master"] });
    expect(() => parseWorkflow("---\nwatch:\n  issues: yes please\n---\n")).toThrow(/watch.issues/);
    expect(() => parseWorkflow("---\nwatch:\n  ci: [1]\n---\n")).toThrow(/watch.ci/);
  });

  it("renders the example WORKFLOW.md with every variable the engine passes", () => {
    const workflow = parseWorkflow(readFileSync(join(import.meta.dirname, "..", "..", "packages", "superagent", "WORKFLOW.example.md"), "utf8"));
    const vars = { bot: "tack[bot]", repo: "a/b", branch: "tack/1-x", base: "main", attempt: 2, note: "", issue: { number: 1, title: "T", body: "B", url: "u", is_pr: false, labels: [], author: "a", comments: [] }, requests: [], ci: [{ name: "test", conclusion: "failure", url: "c", summary: "", excerpt: "boom", log_path: "/w/.git/superagent-ci/1-test.log" }], ci_sha: "abc" };
    const out = renderPrompt(workflow.template, vars);
    expect(out).toContain("CI failed on abc");
    expect(out).toContain("full log at /w/.git/superagent-ci/1-test.log");
    expect(renderPrompt(DEFAULT_TEMPLATE, vars)).toContain("Full log: /w/.git/superagent-ci/1-test.log");
  });

  it("renders strictly: an unknown variable fails the attempt", () => {
    expect(() => renderPrompt("{{ nope }}", {})).toThrow();
    const vars = { bot: "tack[bot]", repo: "a/b", branch: "tack/1-x", base: "main", attempt: 1, note: "", issue: { number: 1, title: "T", body: "B", url: "u", is_pr: false, labels: [], author: "a", comments: [] }, requests: [{ kind: "mention", actor: "alice", body: "@tack go" }], ci: [], ci_sha: "" };
    expect(renderPrompt(DEFAULT_TEMPLATE, vars)).toContain("- [mention] @alice: @tack go");
  });

  it("reads the last result block only when well formed", () => {
    expect(parseResult('x <tack-result>{"status":"ready","summary":"a"}</tack-result> <tack-result>{"status":"waiting","summary":"b"}</tack-result>')).toEqual({ status: "waiting", summary: "b" });
    expect(parseResult("<tack-result>{bad json}</tack-result>")).toBeUndefined();
    expect(parseResult('<tack-result>{"status":"done"}</tack-result>')).toBeUndefined();
    expect(parseResult(undefined)).toBeUndefined();
  });
});

describe("config, store, backoff, workspaces", () => {
  it("parses config with defaults and rejects nonsense", () => {
    expect(parseConfig({ stateDir: "/s", repos: ["a/b"] })).toMatchObject({ trigger: "@tack-bot", botLogin: "tack-bot[bot]", auth: "app", maxWorkers: 2, defaultDriver: "codex", codexCommand: ["codex", "app-server"] });
    expect(() => parseConfig({ stateDir: "/s", botLogin: "my-account" })).toThrow(/botLogin/);
    expect(() => parseConfig({ stateDir: "/s", repos: ["nope"] })).toThrow(/repos/);
    expect(() => parseConfig({ stateDir: "/s", maxWorkers: 0 })).toThrow(/maxWorkers/);
    expect(parseConfig({ stateDir: "/s" }).codexSandbox).toBe("workspace-write");
    expect(() => parseConfig({ stateDir: "/s", codexSandbox: "yolo" })).toThrow(/codexSandbox/);
    expect(() => parseConfig({})).toThrow(/stateDir/);
  });

  it("tells transient GitHub and network trouble from real failures", () => {
    expect(isTransient(Object.assign(new Error("x"), { status: 503 }))).toBe(true);
    expect(isTransient(Object.assign(new Error("x"), { status: 429 }))).toBe(true);
    expect(isTransient(new TypeError("fetch failed"))).toBe(true);
    expect(isTransient(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(true);
    expect(isTransient(new Error("git fetch: fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com"))).toBe(true);
    expect(isTransient(Object.assign(new Error("x"), { status: 404 }))).toBe(false);
    expect(isTransient(new Error("WORKFLOW.md agent.driver must be codex or claude"))).toBe(false);
  });

  it("excerpts a CI log around failures and at its tail", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`);
    lines[100] = "TestFoo FAILED (Timeout)";
    lines[101] = "  fail-on-cache-miss: false";
    const out = excerpt(lines.join("\n"));
    expect(out).toContain("line 98\nline 99\nTestFoo FAILED (Timeout)");
    expect(out).toContain("line 499");
    expect(out).not.toContain("line 300");
    expect(excerpt("x".repeat(10_000), 100)).toHaveLength(101);
  });

  it("follows Symphony's backoff", () => {
    expect([1, 2, 3, 6].map((n) => failureBackoffMs(n, 300_000))).toEqual([10_000, 20_000, 40_000, 300_000]);
  });

  it("persists the file store atomically and reloads it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "superagent-store-")), "s.json");
    const a = new FileStore(path);
    await a.triggers.put("comment:1", 5);
    await a.global.set({ paused: true, cursors: { "a/b": "t" }, effectSeq: 3 });
    await a.close();
    const b = new FileStore(path);
    expect(b.triggers.get("comment:1")).toBe(5);
    expect(b.global.get()).toEqual({ paused: true, cursors: { "a/b": "t" }, effectSeq: 3 });
  });

  it("keeps workspace paths inside the repository's home", () => {
    const w = new Workspaces("/state", { gitRemote: async () => ({ url: "" }), identity: { name: "n", email: "e" } });
    expect(w.path("acme/demo", 3)).toBe("/state/work/acme__demo/3");
    expect(new Workspaces((repo) => `/ws/${repo.replace("/", "__")}`, { gitRemote: async () => ({ url: "" }), identity: { name: "n", email: "e" } }).path("acme/demo", 3)).toBe("/ws/acme__demo/3");
    for (const bad of ["../..", "..", "a/..", "a/b/c", "a b/c"]) expect(() => w.path(bad, 3)).toThrow(/not a repository/);
  });
});

describe("Codex driver (fake app-server)", () => {
  const script = join(import.meta.dirname, "..", "superagent-app-server.mjs");

  it("starts a thread in the workspace, runs turns on it, declines approvals, and reports usage", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-codex-"));
    const logPath = join(cwd, "..", `${cwd.split("/").pop()}.log`);
    const events: WorkerEvent[] = [];
    const driver = new CodexDriver([process.execPath, script]);
    const session = await driver.open({ cwd, env: { FAKE_LOG: logPath }, signal: new AbortController().signal, onEvent: (e) => events.push(e), access: "workspace-write", codex: { networkAccess: false } });
    expect(session.ref).toBe("thread-new");
    expect(await session.turn("first")).toEqual({ status: "completed", answer: "done: first", usage: { input: 10, output: 5 } });
    expect((await session.turn("second")).answer).toBe("done: second");
    await session.close();
    expect(readFileSync(join(cwd, "turn-2.txt"), "utf8")).toBe("second");
    expect(events.some((e) => e.type === "command" && e.text === "ls")).toBe(true);
    const sent = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const start = sent.find((m) => m.method === "thread/start");
    expect(start.params).toMatchObject({ cwd, approvalPolicy: "never", sandbox: "workspace-write" });
    const turn = sent.find((m) => m.method === "turn/start");
    expect(turn.params.sandboxPolicy).toMatchObject({ type: "workspaceWrite", writableRoots: [cwd], networkAccess: false });
    expect(sent.filter((m) => m.id === 901 && m.result?.decision === "decline")).toHaveLength(1);
  });

  it("resumes a thread, and falls back to a new one when it is gone", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-codex-"));
    const driver = new CodexDriver([process.execPath, script]);
    const a = await driver.open({ cwd, access: "workspace-write", resume: "thread-old", env: {}, signal: new AbortController().signal, onEvent: () => {} });
    expect([a.ref, a.resumed]).toEqual(["thread-old", true]);
    await a.close();
    const b = await driver.open({ cwd, access: "workspace-write", resume: "gone", env: {}, signal: new AbortController().signal, onEvent: () => {} });
    expect([b.ref, b.resumed]).toEqual(["thread-new", false]);
    await b.close();
  });

  it("interrupts a turn when the attempt is aborted", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-codex-"));
    const abort = new AbortController();
    const session = await new CodexDriver([process.execPath, script]).open({ cwd, access: "workspace-write", env: {}, signal: abort.signal, onEvent: () => {} });
    const pending = session.turn("hang");
    setTimeout(() => abort.abort(), 100);
    expect((await pending).status).toBe("interrupted");
    await session.close();
  });

  it("says how a server that died mid-turn exited", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-codex-"));
    const session = await new CodexDriver([process.execPath, script]).open({ cwd, access: "workspace-write", env: {}, signal: new AbortController().signal, onEvent: () => {} });
    expect(await session.turn("die")).toEqual({ status: "failed", error: "codex app-server exited (code 7)" });
    await session.close();
  });

  it("does not hand GitHub credentials to the worker", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-codex-"));
    const logPath = join(cwd, "..", `${cwd.split("/").pop()}.env`);
    process.env.SUPERAGENT_GITHUB_TOKEN = "ghp_secret";
    process.env.GH_TOKEN = "ghp_secret2";
    try {
      const envScript = join(cwd, "..", `${cwd.split("/").pop()}-env.mjs`);
      const { writeFileSync } = await import("node:fs");
      writeFileSync(envScript, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.env)); await import(${JSON.stringify(script)});`);
      const session = await new CodexDriver([process.execPath, envScript]).open({ cwd, access: "workspace-write", env: { SUPERAGENT_TASK: "a/b#1" }, signal: new AbortController().signal, onEvent: () => {} });
      await session.close();
      const seen = JSON.parse(readFileSync(logPath, "utf8"));
      expect(seen.SUPERAGENT_TASK).toBe("a/b#1");
      expect(seen.SUPERAGENT_GITHUB_TOKEN).toBeUndefined();
      expect(seen.GH_TOKEN).toBeUndefined();
    } finally {
      delete process.env.SUPERAGENT_GITHUB_TOKEN;
      delete process.env.GH_TOKEN;
    }
  });

  it("explains a missing binary", async () => {
    await expect(new CodexDriver(["/nonexistent/codex", "app-server"]).open({ cwd: tmpdir(), access: "workspace-write", env: {}, signal: new AbortController().signal, onEvent: () => {} })).rejects.toThrow(/cannot start app-server/);
  });
});

describe("Claude driver (fake CLI)", () => {
  const script = join(import.meta.dirname, "..", "superagent-claude-cli.mjs");

  it("runs each turn as one print-mode process and resumes by session id, without GitHub credentials", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-claude-"));
    const log = join(cwd, "calls.jsonl");
    process.env.SUPERAGENT_GITHUB_TOKEN = "ghp_secret";
    try {
      const events: WorkerEvent[] = [];
      const session = await new ClaudeDriver({ command: [process.execPath, script] }).open({ cwd, access: "full", env: { FAKE_LOG: log }, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
      const first = session.ref;
      expect(await session.turn("one")).toEqual({ status: "completed", answer: "ok: one", usage: { input: 3, output: 2 } });
      expect(await session.turn("two")).toMatchObject({ status: "completed", answer: "ok: two" });
      expect(events.some((e) => e.type === "command" && e.text === "npm test")).toBe(true);
      const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(calls[0].args).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json", "--dangerously-skip-permissions", "--session-id", first]));
      expect(calls[1].args).toEqual(expect.arrayContaining(["--resume", first]));
      expect(calls[0].stdin).toBe("one");
      expect(calls[0].cwd).toBe(realpathSync(cwd)); // macOS: /var is a link to /private/var
      expect(calls[0].env.IS_SANDBOX).toBe("1");
      expect(calls[0].env.SUPERAGENT_GITHUB_TOKEN).toBeUndefined();
    } finally {
      delete process.env.SUPERAGENT_GITHUB_TOKEN;
    }
  });

  it("starts a new session when the one to resume is gone", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-claude-"));
    const log = join(cwd, "calls.jsonl");
    const session = await new ClaudeDriver({ command: [process.execPath, script] }).open({ cwd, access: "full", resume: "gone", env: { FAKE_LOG: log }, signal: new AbortController().signal, onEvent: () => {} });
    expect((await session.turn("x")).status).toBe("completed");
    expect(session.ref).not.toBe("gone");
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls.map((c: { args: string[] }) => c.args.includes("--resume"))).toEqual([true, false]);
  });

  it("reports a failed result and a missing binary", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superagent-claude-"));
    const failing = await new ClaudeDriver({ command: [process.execPath, script] }).open({ cwd, access: "full", env: {}, signal: new AbortController().signal, onEvent: () => {} });
    expect(await failing.turn("fail")).toMatchObject({ status: "failed", error: "model overloaded" });
    const missing = await new ClaudeDriver({ command: ["/nonexistent/claude"] }).open({ cwd, access: "full", env: {}, signal: new AbortController().signal, onEvent: () => {} });
    expect((await missing.turn("x")).error).toMatch(/cannot start/);
  });
});
