import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewOnly } from "../../packages/superagent/src/core/review-only.ts";
import { apply } from "../../packages/superagent/src/index.ts";
import { REVIEW_SERVICE } from "../../packages/devkit/src/review.ts";
import type { OpenSpec, WorkerDriver } from "../../packages/superagent/src/worker/types.ts";
import type { IssueSnapshot } from "../../packages/superagent/src/tracker/types.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const req = { repo: "owner/repo", number: 8, headSha: "1".repeat(40), evidence: "a".repeat(64) };
const signal = new AbortController().signal;

function reviewFixture(options: { answer?: string; changeHead?: boolean; edit?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "superagent-review-"));
  roots.push(dir);
  const issue: IssueSnapshot = {
    repo: req.repo,
    number: req.number,
    isPr: true,
    title: "New PR",
    body: req.evidence,
    url: "link",
    state: "open",
    merged: false,
    labels: [],
    author: "user",
    comments: [],
    headSha: req.headSha,
  };
  const sessions: OpenSpec[] = [];
  const writes: { body: string; commitId?: string }[] = [];
  const tracker = {
    identity: { name: "tack-bot[bot]", email: "tack-bot[bot]@users.noreply.github.com" },
    issue: async () => issue,
    request: async (_repo: string, method: string, path: string) => {
      expect(method).toBe("GET");
      if (path.includes("/reviews?")) return [];
      if (path.includes("/files?")) return [{ filename: "src/a.cpp", patch: "+ double d;" }];
      expect(path).toContain("/contents/src/a.cpp?ref=" + req.headSha);
      return { encoding: "base64", content: Buffer.from("double d;").toString("base64") };
    },
    writer: {
      review: async (_repo: string, _number: number, spec: { body: string; commitId?: string }) => {
        writes.push(spec);
        return { id: 432, url: "https://github.com/owner/repo/pull/8#pullrequestreview-432", author: "tack-bot[bot]" };
      },
    },
  };
  const driver: WorkerDriver = {
    name: "codex",
    open: async (spec) => {
      sessions.push(spec);
      return {
        ref: "new-session",
        resumed: false,
        close: async () => {},
        turn: async (prompt) => {
          expect(prompt).toContain("1 double d;");
          expect(prompt).toContain(req.headSha);
          if (options.changeHead) issue.headSha = "2".repeat(40);
          if (options.edit) spec.onEvent({ type: "file", text: "changed" });
          return {
            status: "completed",
            answer:
              options.answer ??
              JSON.stringify({ verdict: "clean", summary: "Checks cover changed inputs.", findings: [] }),
          };
        },
      };
    },
  };
  const instance = () => new ReviewOnly([req.repo], dir, tracker, driver);
  return { sessions, writes, instance, issue, dir };
}

describe("Superagent review-only service", () => {
  it("does not start the coding scheduler or publish management tools", async () => {
    const exposed: string[] = [];
    const ctx = { provide: (name: string) => exposed.push(name) } as unknown as Parameters<typeof apply>[0];
    await expect(apply(ctx, { reviewOnly: true, repos: [] })).rejects.toThrow(/allowlist/);
    await expect(apply(ctx, { reviewOnly: true, repos: [req.repo], auth: "token" })).rejects.toThrow(/GitHub App/);
    await apply(ctx, { reviewOnly: true, repos: [req.repo] });
    expect(exposed).toEqual([REVIEW_SERVICE]);
  });
  it("posts only a pinned review, cleans the fresh session and deduplicates after restart", async () => {
    const { sessions, writes, instance } = reviewFixture();
    const service = instance();
    const [one, two] = await Promise.all([service.review(req, signal), service.review(req, signal)]);
    expect(one).toEqual(two);
    expect(one.reviewId).toBe("432");
    expect(one.author).toBe("tack-bot[bot]");
    expect(writes.length).toBe(1);
    expect(writes[0]!.commitId).toBe(req.headSha);
    expect(sessions[0]?.resume).toBeUndefined();
    expect(sessions[0]).toMatchObject({ access: "read-only" });
    expect(sessions[0]?.codex).toBeUndefined();
    expect(existsSync(sessions[0]!.cwd)).toBe(false);
    expect(await instance().review(req, signal)).toEqual(one);
    expect(sessions.length).toBe(1);
    expect(writes.length).toBe(1);
  });
  it("does not reuse or repost an unsigned or differently signed review", async () => {
    const { dir, writes, instance, sessions } = reviewFixture();
    const receipt = await instance().review(req, signal);
    const root = join(dir, "review-only");
    const file = join(root, readdirSync(root)[0]!);
    for (const author of [undefined, "someone", "different[bot]"]) {
      writeFileSync(file, JSON.stringify({ ...receipt, author }));
      await expect(instance().review(req, signal)).rejects.toThrow(/matching GitHub App author/);
    }
    expect(sessions).toHaveLength(1);
    expect(writes).toHaveLength(1);
  });
  it("preserves C++ angle brackets and rejects concurrent requests for different evidence", async () => {
    const f = reviewFixture({
      answer: JSON.stringify({ verdict: "clean", summary: "kernel<3> preserves results. @name", findings: [] }),
    });
    const service = f.instance();
    const first = service.review(req, signal);
    await expect(service.review({ ...req, evidence: "b".repeat(64) }, signal)).rejects.toThrow(/evidence changed/);
    expect((await first).verdict).toBe("clean");
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]!.body).toContain("kernel&lt;3&gt;");
    expect(f.writes[0]!.body).not.toContain("@name");
  });
  it("returns structured changes for AutoDev without implementing them", async () => {
    const findings = [{ path: "src/a.cpp", line: 1, severity: "blocking", message: "Check zero dimensions." }];
    const f = reviewFixture({
      answer: JSON.stringify({ verdict: "changes_requested", summary: "One correctness problem.", findings }),
    });
    expect((await f.instance().review(req, signal)).findings).toEqual(findings);
    expect(f.writes[0]!.body).toContain("src/a.cpp:1");
  });
  it("never posts after a stale head, attempted edit, invalid reply, fabricated path, or mismatched evidence", async () => {
    for (const opts of [
      { changeHead: true },
      { edit: true },
      { answer: "no structured result" },
      {
        answer: JSON.stringify({
          verdict: "clean",
          summary: "yes",
          findings: [{ path: "src/b.cpp", line: 3, severity: "blocking", message: "bad" }],
        }),
      },
    ]) {
      const f = reviewFixture(opts);
      await expect(f.instance().review(req, signal)).rejects.toThrow();
      expect(f.writes).toEqual([]);
    }
    const f = reviewFixture();
    await expect(f.instance().review({ ...req, repo: "other/repo" }, signal)).rejects.toThrow(/unauthorized/);
    await expect(f.instance().review({ ...req, evidence: "b".repeat(64) }, signal)).rejects.toThrow(/Stale/);
    expect(f.sessions).toEqual([]);
  });
});
