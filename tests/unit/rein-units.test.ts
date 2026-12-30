import { createHmac, generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { parseConfig } from "../../packages/rein/src/config.ts";
import { FileStore } from "../../packages/rein/src/core/store.ts";
import { failureBackoffMs } from "../../packages/rein/src/core/model.ts";
import { isTransient, UnconfirmedWrite } from "../../packages/rein/src/tracker/types.ts";
import { appJwt, AppAuth } from "../../packages/rein/src/tracker/github/auth.ts";
import { GitHubTracker, mentions, webOrigin } from "../../packages/rein/src/tracker/github/tracker.ts";
import { toTriggers, verifySignature, webhookHandler } from "../../packages/rein/src/tracker/github/webhook.ts";
import { NO_WATCH, parseWatch } from "../../packages/rein/src/workflow.ts";
import { Workspaces } from "../../packages/rein/src/workspace/workspaces.ts";
import { asksReview } from "../../packages/rein/src/reading.ts";
import { botConfig } from "../rein-harness.ts";

const OPTS = { trigger: "@mokoton", botLogin: "mokoton[bot]", repos: ["acme/demo"] };
const repository = { full_name: "acme/demo" };

describe("mentions", () => {
  it("matches the trigger as a word, any case, not inside emails or longer names", () => {
    expect(mentions("@tack fix it", "@tack")).toBe(true);
    expect(mentions("hey @Tack: please", "@tack")).toBe(true);
    expect(mentions("cc @tackly", "@tack")).toBe(false);
    expect(mentions("mail bob@tack.com", "@tack")).toBe(false);
    expect(mentions("@mokoton", "@tack")).toBe(false);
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
    const comment = { id: 7, body: "@mokoton go", html_url: "https://github.com/acme/demo/issues/3#c7" };
    expect(toTriggers("issue_comment", { action: "created", repository, sender: { login: "alice" }, issue: { number: 3 }, comment }, OPTS)).toMatchObject([{ id: "comment:7", kind: "mention", number: 3, isPr: false, actor: "alice", commentId: 7 }]);
    expect(toTriggers("issue_comment", { action: "created", repository, sender: { login: "mokoton[bot]" }, issue: { number: 3 }, comment }, OPTS)).toEqual([]);
    expect(toTriggers("issue_comment", { action: "created", repository, sender: { login: "alice" }, issue: { number: 3 }, comment: { ...comment, body: "@mokoton ok\n<!-- tack-rein -->" } }, OPTS)).toEqual([]);
    expect(toTriggers("issue_comment", { action: "created", repository: { full_name: "x/y" }, sender: { login: "a" }, issue: { number: 3 }, comment }, OPTS)).toEqual([]);
    expect(toTriggers("issues", { action: "closed", repository, sender: { login: "alice" }, issue: { number: 4, closed_at: "t" } }, OPTS)).toMatchObject([{ id: "closed:4:t", kind: "closed" }]);
    expect(toTriggers("pull_request_review_comment", { action: "created", repository, sender: { login: "bob" }, pull_request: { number: 9 }, comment: { id: 5, body: "@mokoton why?" } }, OPTS)).toMatchObject([{ id: "review-comment:5", kind: "mention", isPr: true, commentType: "review" }]);
    expect(toTriggers("pull_request", { action: "closed", repository, sender: { login: "alice" }, pull_request: { number: 9, merged: true, closed_at: "t" } }, OPTS)).toMatchObject([{ kind: "merged", number: 9 }]);
  });

  it("serves a node:http route that rejects bad signatures and hands accepted triggers over", async () => {
    const received: unknown[] = [];
    const handler = webhookHandler({ secret: async () => "s3cret", options: () => OPTS, intake: (t) => received.push(...t), log: () => {} });
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    const body = JSON.stringify({ action: "created", repository, sender: { login: "alice" }, issue: { number: 3 }, comment: { id: 8, body: "@mokoton hi", html_url: "u" } });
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
    const t = new GitHubTracker({ apiUrl, auth, readAuth: { kind: "token", token: async () => "tok" }, trigger: OPTS.trigger, fetchImpl: api.impl, now: () => Date.parse("2026-12-09T12:00:00Z") });
    return { t, seen: api.seen };
  };

  it("starts from now on the first poll, then reports the comments that mention it", async () => {
    const by = (login: string) => ({ user: { login }, created_at: "", updated_at: "" });
    const { t } = tracker({
      "GET /repos/acme/demo/issues/comments": [
        { id: 1, body: "@mokoton do X", ...by("alice"), html_url: "https://github.com/acme/demo/issues/5#c1", issue_url: "https://api.github.com/repos/acme/demo/issues/5" },
        { id: 2, body: "@mokoton done", ...by("mokoton[bot]"), html_url: "x", issue_url: ".../5" },
        { id: 30, body: "@mokoton said: done\n<!-- tack-rein -->", ...by("alice"), html_url: "x", issue_url: ".../5" },
        { id: 3, body: "unrelated", ...by("bob"), html_url: "x", issue_url: ".../5" },
      ],
      "GET /repos/acme/demo/pulls/comments": [
        { id: 4, body: "rename this", ...by("bob"), html_url: "https://github.com/acme/demo/pull/9#r4", pull_request_url: ".../pulls/9" },
        { id: 5, body: "@mokoton why?", ...by("bob"), html_url: "https://github.com/acme/demo/pull/9#r5", pull_request_url: ".../pulls/9" },
      ],
    });
    expect((await t.poll("acme/demo", undefined, NO_WATCH)).triggers).toEqual([]);
    const { triggers, cursor } = await t.poll("acme/demo", "2026-12-09T11:00:00Z", NO_WATCH);
    expect(cursor).toBe("2026-12-09T11:59:50.000Z");
    expect(triggers.map((x) => [x.id, x.kind, x.number, x.actor])).toEqual([["comment:1", "mention", 5, "alice"], ["review-comment:5", "mention", 9, "bob"]]);
  });

  it("reports what a repository watches: every open pull request's head from the first poll on, then new issues", async () => {
    const issue = (number: number, created_at: string, login: string, more = {}) => ({ number, created_at, html_url: `i${number}`, title: "T", body: "", user: { login }, ...more });
    const pull = (number: number, more = {}) => ({ number, html_url: `p${number}`, user: { login: "frank" }, head: { sha: `h${number}` }, ...more });
    const { t, seen } = tracker({
      "GET /repos/acme/demo/issues/comments": [],
      "GET /repos/acme/demo/pulls/comments": [],
      "GET /repos/acme/demo/issues": [issue(20, "2026-12-09T11:30:00Z", "erin"), issue(21, "2026-12-09T10:00:00Z", "erin"), issue(22, "2026-12-09T11:40:00Z", "mokoton[bot]"), issue(23, "2026-12-09T11:41:00Z", "erin", { pull_request: {} })],
      "GET /repos/acme/demo/pulls": [pull(30), pull(31, { draft: true }), pull(32)],
    });
    const watch = { issues: true, pullRequests: true };
    const ids = async (since?: string) => (await t.poll("acme/demo", since, watch)).triggers.map((x) => x.id);
    expect(await ids()).toEqual(["pushed:30:h30", "pushed:32:h32"]); // 31 is a draft
    expect(await ids("2026-12-09T11:00:00Z")).toEqual(["pushed:30:h30", "pushed:32:h32", "opened:20"]); // 21 is old, 22 the bot's own, 23 a pull request
    seen.length = 0;
    await t.poll("acme/demo", "2026-12-09T11:00:00Z", NO_WATCH);
    expect(seen.every((path) => path.includes("/comments"))).toBe(true);
  });

  it("checks write permission and keeps the token out of git URLs", async () => {
    const { t } = tracker({
      "GET /repos/acme/demo/collaborators/alice/permission": { permission: "write" },
      "GET /repos/acme/demo/collaborators/eve/permission": { permission: "read" },
    });
    expect(await t.canDirect("acme/demo", "alice")).toBe(true);
    expect(await t.canDirect("acme/demo", "eve")).toBe(false);
    expect(await t.canDirect("acme/demo", "nobody")).toBe(false); // 404
    expect(await t.gitRemote("acme/demo")).toEqual({ url: "https://github.com/acme/demo.git", token: "tok" });
    expect(webOrigin("https://ghe.corp/api/v3")).toBe("https://ghe.corp");
  });

  it("never falls back to a development token for comments, reactions or reviews when the App is unavailable", async () => {
    const { t, seen } = tracker({});
    await expect(t.writer.comment("acme/demo", 3, "reply")).rejects.toThrow(/github.privateKeyFile/);
    await expect(t.writer.react("acme/demo", 3, "issue", "eyes")).rejects.toThrow(/github.privateKeyFile/);
    await expect(t.writer.review("acme/demo", 3, { body: "review", commitId: "a" })).rejects.toThrow(/github.privateKeyFile/);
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
      if (path === "/repos/acme/demo/installation") return Response.json({ id: 77, app_slug: "mokoton" });
      if (path === "/app/installations/77/access_tokens") return Response.json({ token: `inst-${++minted}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const auth = new AppAuth("https://api.github.com", async (n) => (n === "appId" ? "123" : pem.replaceAll("\n", "\\n")), "mokoton[bot]", impl);
    expect(await auth.token("acme/demo")).toBe("inst-1");
    expect(await auth.token("acme/demo")).toBe("inst-1");
  });

  it("verifies the installation login before minting, including when discovering repositories", async () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const paths: string[] = [];
    const auth = new AppAuth("https://api.github.com", async (n) => n === "appId" ? "123" : pem, "mokoton[bot]", async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      const wrong = { id: 77, app_slug: "other" };
      return Response.json(path === "/app/installations" ? [wrong] : wrong);
    });
    await expect(auth.token("acme/demo")).rejects.toThrow(/installation for mokoton/);
    await expect(auth.repositories()).rejects.toThrow(/installation for mokoton/);
    expect(paths).toEqual(["/repos/acme/demo/installation", "/app/installations"]);
  });

  it("posts discussions as the installed App and verifies the bot and reviewed commit on every receipt", async () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const apiUrl = "https://api.github.com";
    const repo = "acme/demo";
    const login = "mokoton[bot]";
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
        return Response.json({ id: 77, app_slug: "mokoton" });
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
    const { writer } = new GitHubTracker({ apiUrl, auth, readAuth, trigger: "@mokoton", fetchImpl: impl });
    await writer.comment(repo, 3, "answer");
    await writer.react(repo, 4, "issue", "eyes");
    const review = { body: "verified", commitId: sha };
    await writer.review(repo, 3, review);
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
  it("says what to watch, and nothing else in it matters", () => {
    expect(parseWatch(undefined)).toEqual(NO_WATCH);
    expect(parseWatch("No front matter.")).toEqual(NO_WATCH);
    expect(parseWatch("---\nagent:\n  driver: gpt\nwatch:\n  issues: true\n  ci: [main]\n---\nText")).toEqual({ issues: true, pullRequests: false });
    expect(() => parseWatch("---\nwatch:\n  issues: yes please\n---\n")).toThrow(/watch.issues/);
    expect(parseWatch(readFileSync(join(import.meta.dirname, "../../packages/rein/WORKFLOW.example.md"), "utf8"))).toEqual({ issues: true, pullRequests: true });
  });
});

describe("requests", () => {
  it("ask for a review when they say so", () => {
    expect(["@mokoton review", "请审阅一下", "Please REVIEW: the loop"].map(asksReview)).toEqual([true, true, true]);
    expect([undefined, "is it fast?", "the reviewer said no", "preview it"].map(asksReview)).toEqual([false, false, false, false]);
  });
});

describe("config, store, backoff, workspaces", () => {
  it("has the bot off until it is switched on, and refuses settings that stand in the wrong place", () => {
    for (const config of [undefined, {}, { bot: { repos: ["a/b"] } }]) expect(parseConfig(config, "/s")).toBeUndefined();
    expect(() => parseConfig({ repos: ["a/b"], auth: "app" }, "/s")).toThrow(/repos, auth.*under bot/);
    expect(() => parseConfig({ bot: true }, "/s")).toThrow(/enabled: true/);
  });

  it("parses the bot's config with defaults and rejects nonsense", () => {
    expect(botConfig("/s", { repos: ["a/b"] })).toMatchObject({ stateDir: "/s", trigger: "@mokoton", botLogin: "mokoton[bot]", auth: "app", maxWorkers: 2, effort: "high" });
    for (const [wrong, message] of [[{ botLogin: "my-account" }, /botLogin/], [{ repos: ["nope"] }, /repos/], [{ maxWorkers: 0 }, /maxWorkers/], [{ defaultDriver: "claude", label: "tack" }, /unknown keys: defaultDriver, label/], [{ auth: "token" }, /allowlist/]] as const) expect(() => botConfig("/s", wrong)).toThrow(message);
  });

  it("tells transient GitHub and network trouble from real failures", () => {
    expect(isTransient(Object.assign(new Error("x"), { status: 503 }))).toBe(true);
    expect(isTransient(Object.assign(new Error("x"), { status: 429 }))).toBe(true);
    expect(isTransient(new TypeError("fetch failed"))).toBe(true);
    expect(isTransient(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(true);
    expect(isTransient(new Error("git fetch: fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com"))).toBe(true);
    for (const full of ["Too Many Requests", "stream disconnected before completion", "model is overloaded"]) expect(isTransient(new Error(full))).toBe(true);
    expect(isTransient(Object.assign(new Error("x"), { status: 404 }))).toBe(false);
    expect(isTransient(new Error("GitHub GET /repos/a/b/issues/429: 404 Not Found"))).toBe(false);
    expect(isTransient(new Error("Codex: Usage limit reached (code: usageLimitExceeded)"))).toBe(false);
    expect(isTransient(new Error("ENOSPC: no space left on device (429)"))).toBe(false);
  });

  it("follows Symphony's backoff", () => {
    expect([1, 2, 3, 6].map((n) => failureBackoffMs(n, 300_000))).toEqual([10_000, 20_000, 40_000, 300_000]);
  });

  it("persists the file store atomically and reloads it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "rein-store-")), "s.json");
    const a = new FileStore(path);
    await a.triggers.put("comment:1", 5);
    await a.global.set({ paused: true, cursors: { "a/b": "t" }, effectSeq: 3 });
    await a.close();
    const b = new FileStore(path);
    expect(b.triggers.get("comment:1")).toBe(5);
    expect(b.global.get()).toEqual({ paused: true, cursors: { "a/b": "t" }, effectSeq: 3 });
  });

  it("keeps workspace paths inside the repository's home", () => {
    const w = new Workspaces("/state", { gitRemote: async () => ({ url: "" }) });
    expect(w.path("acme/demo", 3)).toBe("/state/work/acme__demo/3");
    expect(new Workspaces((repo) => `/ws/${repo.replace("/", "__")}`, { gitRemote: async () => ({ url: "" }) }).path("acme/demo", 3)).toBe("/ws/acme__demo/3");
    for (const bad of ["../..", "..", "a/..", "a/b/c", "a b/c"]) expect(() => w.path(bad, 3)).toThrow(/not a repository/);
  });
});
