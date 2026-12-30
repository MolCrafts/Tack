/** The bot from an event to its words on GitHub. */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { readDoc } from "../../packages/lab/src/index.ts";
import { JUDICIOUS_ROOT } from "../../packages/devkit/src/index.ts";
import { FileStore } from "../../packages/rein/src/core/store.ts";
import { gitRemotes, repoHome, repoWorkspace } from "../../packages/rein/src/lab.ts";
import { UnconfirmedWrite } from "../../packages/rein/src/tracker/types.ts";
import { git, hangs, mention, reads, reviewed } from "../rein-fakes.ts";
import { KEY, opened, pushed, REPO, rein } from "../rein-harness.ts";

describe("engine: a question", () => {
  it("is acknowledged, read for in a checkout of its own, and answered in a comment", async () => {
    let head = "";
    const t = rein((spec) => ((head = git(spec.cwd, "rev-parse", "HEAD")), reads(spec)));
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.task(KEY)).toMatchObject({ stage: "done", mode: "answer", attempts: 1, pending: [], summary: "It prints hello." });
    expect(t.tracker.kinds()).toEqual(["react", "comment"]);
    expect(t.tracker.comments()[0]).toMatch(/^It prints hello\.\n[\s\S]*<!-- tack-rein -->/);
    expect(t.asked).toHaveLength(1);
    expect(t.asked[0]).toMatchObject({ cwd: t.checkout(1), effort: "high" });
    expect(t.asked[0]).not.toHaveProperty("schema");
    expect(t.asked[0]!.prompt).toContain("@mokoton what does it print?");
    expect(t.asked[0]!.prompt).toContain("Issue 1");
    expect(head).toBe(git(t.remote, "rev-parse", "main"));
    // The checkout went with the task, and nothing was pushed.
    expect(existsSync(t.checkout(1))).toBe(false);
    expect(git(t.remote, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  });

  it("is taken once from webhook and polling, from people with write access, in the repositories served", async () => {
    const t = rein(reads);
    expect(await t.engine.intake([mention(REPO, 1, 11), { ...mention(REPO, 1, 11), source: "poll" }])).toEqual(["stored", "duplicate"]);
    expect(await t.engine.intake([mention(REPO, 1, 12, "@mokoton do it", "stranger")])).toEqual(["filtered"]);
    expect(await t.engine.intake([mention("other/repo", 1, 13)])).toEqual(["filtered"]);
  });

  it("on a pull request is answered from its head, and is a review only when it asks for one", async () => {
    const t = rein(reads);
    const sha = t.pull(7);
    await t.engine.intake([mention(REPO, 7, 11, "@mokoton is this fast?")]);
    await t.settle();
    expect(t.tracker.kinds()).toEqual(["react", "comment"]);
    expect(t.asked[0]!.prompt).toMatch(/^ANSWER on pull request #7/);
    await t.engine.intake([mention(REPO, 7, 12, "@mokoton please review, above all the loop")]);
    await t.settle();
    expect(t.tracker.kinds()).toEqual(["react", "comment", "react", "review"]);
    expect(t.asked[1]!.prompt).toContain("above all the loop");
    expect(t.asked[1]!.prompt).not.toContain("is this fast?");
    expect(t.engine.task(`${REPO}#7`)).toMatchObject({ stage: "done", mode: "review", reviewedSha: sha });
  });

  it("is read for as hard as the bot is set to", async () => {
    const t = rein(reads, { config: { effort: "medium" } });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.asked[0]).toMatchObject({ effort: "medium" });
  });
});

describe("engine: a review", () => {
  it("is of each new head once, on the commit it read, with the change as a file", async () => {
    let diff = "";
    const t = rein(({ cwd, prompt }) => {
      const path = /also in (\S+change\.diff)/.exec(prompt)![1]!;
      expect(path).toContain(join(cwd, ".git"));
      diff = readFileSync(path, "utf8");
      return reviewed(cwd, { summary: "One problem.", problems: [{ title: "Off by one", kind: "correctness", where: "feature.txt:1", evidence: "line 1\nline 2", expected: "zero" }], suggestions: [{ title: "Split it", where: "feature.txt", problem: "Too long.", change: "Two files." }] });
    });
    const first = t.pull(7);
    expect(await t.engine.intake([pushed(7, first)])).toEqual(["stored"]);
    await t.settle();
    expect(t.asked[0]).toMatchObject({ schema: { required: ["head_sha", "summary", "problems", "suggestions"] } });
    expect(t.asked[0]!.prompt).toMatch(/^REVIEW pull request #7/);
    expect(t.asked[0]!.prompt).toContain(JUDICIOUS_ROOT);
    expect(diff).toContain("+new feature");
    const [, , posted] = t.tracker.calls[0]!.args as [string, number, { body: string; commitId: string }];
    expect(posted.commitId).toBe(first);
    expect(posted.body).toMatch(/^One problem\.\n\n### Problems\n\n- \*\*Off by one\*\* \(correctness, `feature\.txt:1`\)\n {2}- Evidence: line 1\n {4}line 2\n {2}- Expected: zero\n\n### Suggestions\n\n- \*\*Split it\*\*/);
    expect(await t.engine.intake([pushed(7, first), { ...pushed(7, first), id: "pushed:again" }])).toEqual(["duplicate", "filtered"]);

    const second = t.pull(7, "newer feature\n");
    expect(await t.engine.intake([pushed(7, second)])).toEqual(["stored"]);
    await t.settle();
    expect(diff).toContain("+newer feature");
    expect(t.tracker.kinds()).toEqual(["review", "review"]);
    expect(t.engine.task(`${REPO}#7`)!.reviewedSha).toBe(second);
  });

  it("of another commit than the one checked out is not posted", async () => {
    const t = rein(({ cwd }) => reviewed(cwd, { head_sha: "deadbeef" }));
    await t.engine.intake([pushed(7, t.pull(7))]);
    await t.settle(1);
    expect(t.engine.task(`${REPO}#7`)).toMatchObject({ stage: "queued", failures: 1, lastError: expect.stringContaining("deadbeef") });
    expect(t.tracker.calls).toEqual([]);
  });
});

describe("engine: an issue", () => {
  it("that is new is answered once unasked, and again when somebody asks", async () => {
    const t = rein(reads);
    await t.engine.intake([opened]);
    await t.settle();
    expect(t.asked[0]!.prompt).toContain("answer the issue itself");
    expect(await t.engine.intake([{ ...opened, id: "opened:again" }])).toEqual(["filtered"]);
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.tracker.comments()).toHaveLength(2);
  });

  it("that closes ends what was being read for it", async () => {
    const reader = hangs();
    const t = rein(reader.script);
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.engine.tick();
    await reader.started;
    await t.engine.intake([{ id: "closed:1:x", source: "webhook", kind: "closed", repo: REPO, number: 1, isPr: false, actor: "alice", receivedAt: 0 }]);
    await t.engine.idle();
    expect(t.engine.task(KEY)).toMatchObject({ stage: "cancelled", summary: "issue closed" });
    expect(t.tracker.comments()).toEqual([]);
  });
});

describe("engine: failures, stalls and restarts", () => {
  it("backs off after a failure, then blocks after maxAttempts, and says so without the reason", async () => {
    const t = rein(() => {
      throw new Error("no login in /root/.codex");
    });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle(1);
    expect(t.engine.task(KEY)).toMatchObject({ stage: "queued", failures: 1, nextRunAt: t.clock.t + 10_000, pending: ["comment:11"] });
    await t.settle(2);
    expect(t.engine.task(KEY)!.attempts).toBe(1); // not due yet
    t.clock.t += 10_000;
    await t.settle();
    expect(t.engine.task(KEY)).toMatchObject({ stage: "blocked", lastError: "no login in /root/.codex" });
    expect(t.tracker.comments()).toHaveLength(1);
    expect(t.tracker.comments()[0]).toContain("after 2 attempts");
    expect(t.tracker.comments()[0]).not.toContain("/root");
    await t.engine.intake([mention(REPO, 1, 12, "@mokoton try again")]);
    expect(t.engine.task(KEY)!.stage).toBe("queued");
  });

  it("does not spend an attempt on an outage of GitHub or a full model service", async () => {
    let full = true;
    const t = rein((spec) => {
      if (full) throw new Error("429 Too Many Requests");
      return reads(spec);
    }, { config: { maxAttempts: 1 } });
    t.tracker.issueErrors.push(Object.assign(new Error("GitHub GET: 503 unavailable"), { status: 503 }), new Error("fetch failed"));
    await t.engine.intake([mention(REPO, 1, 11)]);
    for (let i = 0; i < 3; i++) {
      await t.settle(2);
      expect(t.engine.task(KEY)).toMatchObject({ stage: "queued", failures: 0, transientFailures: i + 1 });
      t.clock.t += 10 * 60_000;
    }
    full = false;
    await t.settle();
    expect(t.engine.task(KEY)).toMatchObject({ stage: "done", failures: 0 });
    expect(t.engine.task(KEY)!.transientFailures).toBeUndefined();
  });

  it("blocks fatal environment errors immediately without spending retries", async () => {
    const t = rein(() => {
      throw new Error("Codex: Usage limit reached (code: usageLimitExceeded)");
    }, { config: { maxAttempts: 3 } });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.task(KEY)).toMatchObject({
      stage: "blocked",
      attempts: 1,
      failures: 1,
      lastError: "Codex: Usage limit reached (code: usageLimitExceeded)",
    });
    expect(t.tracker.comments()).toHaveLength(1);
    expect(t.tracker.comments()[0]).toContain("I could not finish this.");
    expect(t.tracker.comments()[0]).not.toContain("after 1 attempts");
  });

  it("interrupts a silent reader and retries, while extending the window during a running command", async () => {
    const reader = hangs();
    const t = rein(reader.script, { config: { stallTimeoutMs: 5_000 } });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.engine.tick();
    await reader.started;
    t.clock.t += 4_000;
    t.asked[0]!.onEvent({ type: "alive" });
    t.clock.t += 4_000;
    await t.engine.tick();
    expect(t.engine.task(KEY)!.stage).toBe("running"); // it was heard of meanwhile
    t.asked[0]!.onEvent({ type: "command_start", text: "npm test" });
    t.clock.t += 10 * 60_000;
    await t.engine.tick();
    expect(t.engine.task(KEY)!.stage).toBe("running"); // long command stays within command budget
    t.asked[0]!.onEvent({ type: "command", text: "npm test" });
    t.clock.t += 6_000;
    await t.engine.tick();
    await t.engine.idle();
    expect(t.engine.task(KEY)).toMatchObject({ stage: "queued", history: [{ outcome: "stalled" }] });
  });

  it("starts paused whenever the deployment says so, and otherwise keeps the last pause or resume", async () => {
    const first = rein(reads);
    await first.engine.start();
    await first.engine.intake([mention(REPO, 1, 11)]);
    await first.engine.setPaused(true);
    await first.engine.stop();
    const again = (config = {}) => rein(reads, { stateDir: first.stateDir, tracker: first.tracker, config });

    const kept = again();
    await kept.engine.start();
    expect(kept.engine.paused).toBe(true);
    await kept.engine.setPaused(false);
    await kept.engine.stop();

    const forced = again({ paused: true });
    await forced.engine.start();
    expect(forced.engine.paused).toBe(true);
    await forced.settle();
    expect(forced.asked).toHaveLength(0);
  });

  it("without resumeOnStart, leaves running and queued work blocked until it is run again, and still takes new events", async () => {
    const reader = hangs();
    const first = rein(reader.script, { config: { maxWorkers: 1 } });
    await first.engine.intake([mention(REPO, 1, 11), mention(REPO, 2, 12, "@mokoton and the second?")]);
    await first.engine.tick();
    await reader.started;
    await first.engine.stop();
    const stored = JSON.parse(readFileSync(first.path, "utf8")).tasks;
    expect([stored[KEY].stage, stored[`${REPO}#2`].stage]).toEqual(["running", "queued"]);
    expect(stored[KEY].history.at(-1)).toMatchObject({ outcome: "interrupted", error: "host stopping" });

    const second = rein(reads, { stateDir: first.stateDir, store: new FileStore(first.path), tracker: first.tracker });
    await second.engine.start();
    await second.settle();
    expect(second.asked).toHaveLength(0);
    for (const n of [1, 2]) expect(second.engine.task(`${REPO}#${n}`)).toMatchObject({ stage: "blocked", lastError: expect.stringContaining("resumeOnStart is off") });
    expect(await second.engine.intake([mention(REPO, 3, 13)])).toEqual(["stored"]);
    await second.settle();
    expect(second.engine.task(`${REPO}#3`)!.stage).toBe("done");
    await second.engine.retry(`${REPO}#2`);
    await second.settle();
    expect(second.asked.at(-1)!.prompt).toContain("and the second?");
    expect(second.engine.task(`${REPO}#2`)!.stage).toBe("done");
  });

  it("never repeats a comment GitHub took under a name it cannot verify", async () => {
    const t = rein(reads);
    let posts = 0;
    t.tracker.writer.comment = async () => {
      posts++;
      throw new UnconfirmedWrite("Unverified GitHub author");
    };
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    t.clock.t += 600_000;
    await t.settle();
    expect(posts).toBe(1);
    expect(t.engine.task(KEY)).toMatchObject({ stage: "done", lastError: "comment: Unverified GitHub author" });
    expect(t.engine.snapshot().effects).toMatchObject({ pending: 0, failed: [{ kind: "comment" }] });
  });
});

describe("engine: records in the repository's workspace", () => {
  it("checks out under the workspace and records each attempt as an execution of the task's run", async () => {
    const root = mkdtempSync(join(tmpdir(), "rein-ws-"));
    const t = rein(reads, { root });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.asked[0]!.cwd).toBe(join(root, "projects", "rein", "work", "acme__demo", "1"));
    const run = join(root, "projects", "rein", "experiments", "acme-demo", "runs", "number=1");
    const execution = JSON.parse(readFileSync(join(run, "executions", "e01", "execution.json"), "utf8")) as Record<string, unknown>;
    expect(execution).toMatchObject({ status: "succeeded", executor: { plugin: "@tack/rein", task: KEY, attempt: 1 } });
    const journal = JSON.parse(readFileSync(join(run, "executions", "e01", "workflow.json"), "utf8")) as { task_configs: { task_id: string; status: string }[] };
    expect(journal.task_configs.map((entry) => [entry.task_id, entry.status])).toEqual([["checkout", "completed"], ["read", "completed"]]);
    expect(readDoc(join(run, "knowledges", "summary.md"))!.body).toContain("It prints hello.");
    expect(readDoc(join(root, "index.md"))!.record.type).toBe("workspace.root");
  });

  it("picks the DSH workspace cloned from the repository, else the first usable one", () => {
    const clone = mkdtempSync(join(tmpdir(), "rein-clone-"));
    git(clone, "init", "-q");
    git(clone, "remote", "add", "origin", "git@github.com:Acme/Demo.git");
    const other = mkdtempSync(join(tmpdir(), "rein-other-"));
    const owned = mkdtempSync(join(tmpdir(), "rein-owned-"));
    writeFileSync(join(owned, "index.md"), "# a project's own index\n");
    expect(gitRemotes(clone)).toEqual(["acme/demo"]);
    expect(repoWorkspace(REPO, [owned, other, clone])).toBe(clone);
    expect(repoWorkspace("acme/else", [owned, other, clone])).toBe(other);
    expect(repoWorkspace("acme/else", [owned])).toBeUndefined();
    // A checkout stays in its workspace when another one is opened, and moves when its own is gone.
    expect(repoWorkspace("acme/else", [other, clone], join(clone, "projects", "rein", "work", "acme__else", "1"))).toBe(clone);
    expect(repoWorkspace("acme/else", [other], join(clone, "projects"))).toBe(other);
    // Records in a checkout stay out of its git status.
    repoHome(clone, REPO);
    expect(readFileSync(join(clone, ".git", "info", "exclude"), "utf8")).toContain("/projects/");
    expect(git(clone, "status", "--porcelain")).toBe("");
  });
});

describe("engine: what a repository asks to be watched", () => {
  it("serves the App's repositories and polls each with what its WORKFLOW.md asks for", async () => {
    const t = rein(reads, { config: { repos: [], pollIntervalMs: 1000 } });
    t.tracker.installed = [REPO];
    t.tracker.workflows.set(REPO, "---\nwatch:\n  issues: true\n---\n");
    t.tracker.queue.push(opened);
    await t.settle();
    expect(t.tracker.polledWatch[0]).toEqual({ issues: true, pullRequests: false });
    expect(t.engine.snapshot().config.repos).toEqual([REPO]);
    expect(t.engine.snapshot().watch).toEqual({ [REPO]: { issues: true, pullRequests: false } });
    expect(t.engine.task(KEY)!.stage).toBe("done");
    expect(await t.engine.intake([mention("other/repo", 1, 50)])).toEqual(["filtered"]);
  });

  it("keeps pollError when an earlier repo fails and a later repo succeeds in the same pass", async () => {
    const t = rein(reads, { config: { repos: ["acme/broken", REPO], pollIntervalMs: 1000 } });
    const origPoll = t.tracker.poll.bind(t.tracker);
    t.tracker.poll = async (repo, since, watch) => {
      if (repo === "acme/broken") throw new Error("403 forbidden");
      return origPoll(repo, since, watch);
    };
    await t.settle(1);
    expect(t.engine.snapshot().health.pollFailures).toBe(1);
    expect(t.engine.snapshot().health.pollError).toContain("acme/broken: Error: 403 forbidden");
    expect(t.engine.snapshot().health.lastPollAt).toBeGreaterThan(0);
  });
});
