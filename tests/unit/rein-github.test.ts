/** The GitHub side: errors that say what they are, the latest discussion, and what polling 0 leaves out. */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "@rstest/core";
import { AppAuth } from "../../packages/rein/src/tracker/github/auth.ts";
import { GitHubError } from "../../packages/rein/src/tracker/github/error.ts";
import { GitHubTracker } from "../../packages/rein/src/tracker/github/tracker.ts";
import { isTransient } from "../../packages/rein/src/tracker/types.ts";
import { mention, reads } from "../rein-fakes.ts";
import { REPO, rein } from "../rein-harness.ts";

const API = "https://api.github.com";
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const secrets = async (name: string) => (name === "appId" ? "123" : pem);

function tracker(answer: (url: URL) => Response) {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    seen.push(`${url.pathname}${url.search}`);
    return answer(url);
  }) as typeof fetch;
  const auth = new AppAuth(API, secrets, "mokoton[bot]", fetchImpl);
  return { seen, t: new GitHubTracker({ apiUrl: API, auth, readAuth: { kind: "token", token: async () => "tok" }, trigger: "@mokoton", fetchImpl, now: () => Date.parse("2026-12-09T12:00:00Z") }) };
}

const failure = async (work: Promise<unknown>): Promise<unknown> => work.then(() => undefined, (error: unknown) => error);

describe("rein: GitHub errors", () => {
  it("an App credential error carries its status, so an outage is known as one", async () => {
    const auth = new AppAuth(API, secrets, "tack[bot]", (async () => new Response("down", { status: 502 })) as typeof fetch);
    for (const work of [auth.token(REPO), auth.repositories()]) {
      const error = await failure(work);
      expect(error).toBeInstanceOf(GitHubError);
      expect(error).toMatchObject({ status: 502 });
      expect(isTransient(error)).toBe(true);
    }
  });

  it("a 403 is transient when it is the rate limit, and only then", async () => {
    const asked = async (response: Response) => isTransient(await failure(tracker(() => response).t.defaultBranch(REPO)));
    expect(await asked(new Response("no", { status: 403, headers: { "x-ratelimit-remaining": "0" } }))).toBe(true);
    expect(await asked(new Response("no", { status: 403, headers: { "retry-after": "60" } }))).toBe(true);
    expect(await asked(Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403 }))).toBe(true);
    expect(await asked(Response.json({ message: "Resource not accessible by integration" }, { status: 403, headers: { "x-ratelimit-remaining": "4999" } }))).toBe(false);
  });

  it("an App outage does not spend an attempt", async () => {
    const t = rein(reads, { config: { maxAttempts: 1 } });
    const auth = new AppAuth(API, secrets, "mokoton[bot]", (async () => new Response("down", { status: 503 })) as typeof fetch);
    const local = t.tracker.gitRemote.bind(t.tracker);
    t.tracker.gitRemote = async () => ({ url: "", token: await auth.token(REPO) });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle(2);
    expect(t.engine.task(`${REPO}#1`)).toMatchObject({ stage: "queued", failures: 0, transientFailures: 1 });
    t.tracker.gitRemote = local;
    t.clock.t += 600_000;
    await t.settle();
    expect(t.engine.task(`${REPO}#1`)!.stage).toBe("done");
  });
});

describe("rein: reading GitHub", () => {
  it("gives the latest comments of a long discussion", async () => {
    const all = Array.from({ length: 205 }, (_, i) => ({ id: i, body: `c${i}`, user: { login: "a" }, created_at: "" }));
    const { t } = tracker((url) => {
      if (!url.pathname.endsWith("/comments")) return Response.json({ number: 3, title: "T", body: "", html_url: "", state: "open", labels: [], user: { login: "a" }, comments: all.length });
      const size = Number(url.searchParams.get("per_page"));
      const page = Number(url.searchParams.get("page") ?? 1);
      return Response.json(all.slice((page - 1) * size, page * size));
    });
    const comments = (await t.issue(REPO, 3))!.comments.map((c) => c.body);
    expect(comments).toHaveLength(30);
    expect([comments[0], comments.at(-1)]).toEqual(["c175", "c204"]);
  });

  it("finds what it already wrote by its marker", async () => {
    const { t } = tracker((url) => {
      if (url.pathname.endsWith("/issues/3/comments")) return Response.json([{ id: 7, body: "x <!-- tack-effect u1 -->" }]);
      if (url.pathname.endsWith("/pulls/3/reviews")) return Response.json([{ id: 8, body: "x <!-- tack-effect u2 -->" }]);
      return new Response("", { status: 404 });
    });
    expect(await t.posted(REPO, { kind: "comment", number: 3, since: 0 }, "<!-- tack-effect u1 -->")).toBe(true);
    expect(await t.posted(REPO, { kind: "review", number: 3, since: 0 }, "<!-- tack-effect u2 -->")).toBe(true);
    expect(await t.posted(REPO, { kind: "comment", number: 3, since: 0 }, "<!-- tack-effect u9 -->")).toBe(false);
  });

  it("gives git a URL without the token in it", async () => {
    expect(await tracker(() => new Response()).t.gitRemote(REPO)).toEqual({ url: "https://github.com/acme/demo.git", token: "tok" });
  });
});

describe("rein: pollIntervalMs 0", () => {
  it("still finds the App's repositories, and says which watches need polling", async () => {
    const t = rein(reads, { config: { repos: [], pollIntervalMs: 0 } });
    t.tracker.installed = [REPO];
    t.tracker.workflows.set(REPO, "---\nwatch:\n  issues: true\n---\n");
    await t.settle(3);
    expect(t.engine.repos()).toEqual([REPO]);
    expect(t.tracker.polledWatch).toEqual([]);
    const warned = t.logs.filter((l) => l.startsWith("warn") && l.includes("pollIntervalMs"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/acme\/demo.*issues/);
    expect(t.engine.snapshot().watch[REPO]!.error).toMatch(/pollIntervalMs/);
    expect(await t.engine.intake([mention(REPO, 1, 11)])).toEqual(["stored"]);
  });
});
