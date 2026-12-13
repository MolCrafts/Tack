import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { parseConfig } from "../../packages/superagent/src/config.ts";
import { Engine } from "../../packages/superagent/src/core/engine.ts";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { Workspaces } from "../../packages/superagent/src/workspace/workspaces.ts";
import { gitRemotes, LabRecorder, repoHome, repoWorkspace } from "../../packages/superagent/src/lab.ts";
import { readDoc } from "../../packages/lab/src/index.ts";
import { commitFile, FakeDriver, FakeTracker, git, mention, result, upstream, type Script } from "../superagent-fakes.ts";

const REPO = "acme/demo";

function setup(script: Script, opts: { files?: Record<string, string>; config?: Record<string, unknown>; store?: FileStore; stateDir?: string; root?: string } = {}) {
  const remote = upstream(opts.files);
  const tracker = new FakeTracker(remote);
  tracker.addIssue(REPO, 1, { title: "Add hello file" });
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), "superagent-state-"));
  const config = parseConfig({ stateDir, repos: [REPO], pollIntervalMs: 0, reconcileMs: 3_600_000, maxAttempts: 2, ...opts.config });
  const clock = { t: 1_000_000 };
  const store = opts.store ?? new FileStore(join(stateDir, "state.json"));
  const driver = new FakeDriver(script);
  const root = opts.root;
  const workspaces = new Workspaces(root === undefined ? stateDir : (repo) => repoHome(root, repo), tracker);
  const engine = new Engine({ config, store, tracker, workspaces, drivers: { codex: driver, claude: driver }, ...(root !== undefined && { recorder: new LabRecorder(() => root) }), now: () => clock.t });
  /** One pass plus whatever attempt it started, then one more pass for the outbox. */
  const settle = async (passes = 4): Promise<void> => {
    for (let i = 0; i < passes; i++) {
      await engine.tick();
      await engine.idle();
    }
  };
  return { remote, tracker, engine, driver, store, stateDir, clock, settle, config };
}

const writesHello: Script = ({ cwd }) => {
  commitFile(cwd, "hello.txt", "hello\n");
  return { status: "completed", answer: result("ready", "Added hello.txt and checked it.") };
};

describe("engine: issue to pull request", () => {
  it("acknowledges, works in its own checkout, pushes, opens a PR and comments", async () => {
    const { tracker, engine, driver, remote, settle } = setup(writesHello);
    expect(await engine.intake([mention(REPO, 1, 11)])).toEqual(["stored"]);
    await settle();

    const task = engine.task(`${REPO}#1`)!;
    expect(task.stage).toBe("waiting");
    expect(task.waitingOn).toBe("ci");
    expect(task.branch).toBe("tack/1-add-hello-file");
    expect(task.prNumber).toBe(100);
    expect(task.pushedSha).toBe(git(remote, "rev-parse", "refs/heads/tack/1-add-hello-file"));
    expect(git(remote, "show", "tack/1-add-hello-file:hello.txt")).toBe("hello");

    expect(tracker.calls.map((c) => c.kind)).toEqual(["react", "pr", "comment"]);
    expect(tracker.calls[1]!.args[1]).toMatchObject({ head: "tack/1-add-hello-file", base: "main", title: "Add hello", body: expect.stringContaining("Closes #1") });
    expect(tracker.comments()[0]).toContain("Pull request: #100");
    expect(tracker.comments()[0]).toContain("<!-- tack-superagent -->");

    // The worker saw the request and the issue; it never saw a credential.
    expect(driver.prompts[0]).toContain("@alice: @tack please add hello.txt");
    expect(driver.prompts[0]).toContain("Issue #1: Add hello file");
    expect(git(task.workspace!, "remote", "get-url", "origin")).not.toContain("token");
  });

  it("dedupes the same event from webhook and polling, and ignores people without write access", async () => {
    const { engine } = setup(writesHello);
    expect(await engine.intake([mention(REPO, 1, 11), { ...mention(REPO, 1, 11), source: "poll" }])).toEqual(["stored", "duplicate"]);
    expect(await engine.intake([mention(REPO, 1, 12, "@tack do it", "stranger")])).toEqual(["filtered"]);
    expect(await engine.intake([mention("other/repo", 1, 13)])).toEqual(["filtered"]);
  });

  it("answers a question without pushing and waits for a person", async () => {
    const { tracker, engine, settle } = setup(() => ({ status: "completed", answer: result("waiting", "Need a decision", "Should hello.txt be uppercase?") }));
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const task = engine.task(`${REPO}#1`)!;
    expect(task.stage).toBe("waiting");
    expect(task.waitingOn).toBe("human");
    expect(tracker.calls.some((c) => c.kind === "pr")).toBe(false);
    expect(tracker.comments()[0]).toContain("Should hello.txt be uppercase?");
  });
});

describe("engine: feedback loop", () => {
  it("fixes CI on the same session and pushes again; a merge finishes the task", async () => {
    let attempt = 0;
    const { tracker, engine, driver, remote, settle, stateDir } = setup(({ cwd, text }) => {
      attempt += 1;
      if (attempt === 1) commitFile(cwd, "hello.txt", "hello\n");
      else {
        expect(text).toContain("CI failed");
        commitFile(cwd, "hello.txt", "hello, fixed\n");
      }
      return { status: "completed", answer: result("ready", `attempt ${attempt}`) };
    });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const first = engine.task(`${REPO}#1`)!;

    // check_suite on the PR number finds the issue's task through prNumber.
    const failed = { id: `checks:100:${first.pushedSha}:failure`, source: "webhook" as const, kind: "checks_failed" as const, repo: REPO, number: 100, isPr: true, actor: "", sha: first.pushedSha!, receivedAt: 0 };
    expect(await engine.intake([failed])).toEqual(["stored"]);
    await settle();
    const second = engine.task(`${REPO}#1`)!;
    expect(driver.opened[1]!.resume).toBe(driver.opened.length > 0 ? "sess-1" : undefined);
    expect(second.pushedSha).not.toBe(first.pushedSha);
    expect(git(remote, "show", "tack/1-add-hello-file:hello.txt")).toBe("hello, fixed");
    expect(tracker.calls.filter((c) => c.kind === "pr")).toHaveLength(1); // existing PR reused

    // A stale CI result for the old sha does nothing.
    expect(await engine.intake([{ ...failed, id: "checks:stale" }])).toEqual(["filtered"]);

    await engine.intake([{ id: "merged:100:x", source: "webhook", kind: "merged", repo: REPO, number: 100, isPr: true, actor: "alice", receivedAt: 0 }]);
    expect(engine.task(`${REPO}#1`)!.stage).toBe("done");
    expect(existsSync(join(stateDir, "work", "acme__demo", "1"))).toBe(false);
  });

  it("keeps polling slow CI past the grace period and still fixes a late failure", async () => {
    let attempt = 0;
    const { tracker, engine, driver, clock, settle } = setup(({ cwd }) => {
      attempt += 1;
      commitFile(cwd, "hello.txt", attempt === 1 ? "hello\n" : "hello, fixed\n");
      return { status: "completed", answer: result("ready", `attempt ${attempt}`) };
    }, { config: { pollIntervalMs: 1_000, reconcileMs: 1_000 } });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const first = engine.task(`${REPO}#1`)!;
    expect(first).toMatchObject({ stage: "waiting", waitingOn: "ci" });

    // CI still running after the grace period: the task reads as ready for review, but CI stays watched.
    clock.t += 31 * 60_000;
    await settle(2);
    expect(engine.task(`${REPO}#1`)!.waitingOn).toBe("review");
    expect(tracker.polledShas.at(-1)).toEqual([first.pushedSha]);

    // The late failure starts a fix attempt on the same session.
    tracker.checksState.set(first.pushedSha!, "failure");
    clock.t += 60_000;
    await settle();
    const second = engine.task(`${REPO}#1`)!;
    expect(driver.opened).toHaveLength(2);
    expect(second.pushedSha).not.toBe(first.pushedSha);
    expect(second).toMatchObject({ stage: "waiting", waitingOn: "ci" });

    // Passing CI on the new sha ends the watch.
    tracker.checksState.set(second.pushedSha!, "success");
    clock.t += 60_000;
    await settle(2);
    expect(engine.task(`${REPO}#1`)).toMatchObject({ waitingOn: "review", ciSha: second.pushedSha });
    clock.t += 60_000;
    await settle(1);
    expect(tracker.polledShas.at(-1)).toEqual([]);
  });

  it("hands the worker the failing CI logs it cannot read itself, kept out of commits", async () => {
    let prompt = "";
    let attempt = 0;
    const { tracker, engine, remote, settle } = setup(({ cwd, text }) => {
      attempt += 1;
      if (attempt === 1) commitFile(cwd, "hello.txt", "hello\n");
      else {
        prompt = text;
        commitFile(cwd, "hello.txt", "hello, fixed\n");
      }
      return { status: "completed", answer: result("ready", `attempt ${attempt}`) };
    });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const sha = engine.task(`${REPO}#1`)!.pushedSha!;
    const log = ["setup ok", ...Array.from({ length: 200 }, (_, i) => `step ${i}`), "test_hello ... FAILED: expected 'hello, world'", "more", "1 tests failed out of 9", "Process completed with exit code 1."].join("\n");
    tracker.ciFailuresBySha.set(sha, [{ name: "test / unit", conclusion: "failure", url: "https://ci/1", summary: "1 failed", log }]);
    await engine.intake([{ id: `checks:100:${sha}:failure`, source: "poll", kind: "checks_failed", repo: REPO, number: 1, isPr: false, actor: "", sha, receivedAt: 0 }]);
    await settle();

    expect(prompt).toContain(`CI failed on the commit last pushed for this task (${sha})`);
    expect(prompt).toContain("### test / unit (failure) https://ci/1");
    expect(prompt).toContain("test_hello ... FAILED: expected 'hello, world'");
    expect(prompt).not.toContain("step 50\n"); // the excerpt, not the whole log
    const path = /Full log: (\S+)/.exec(prompt)![1]!;
    expect(path).toContain(`${join(".git", "superagent-ci")}`);
    expect(readFileSync(path, "utf8")).toBe(log);
    expect(git(remote, "ls-tree", "-r", "--name-only", "tack/1-add-hello-file")).not.toContain("superagent-ci");
  });

  it("retries GitHub outages without spending the task's attempts", async () => {
    const { tracker, engine, clock, settle } = setup(writesHello, { config: { maxAttempts: 1 } });
    const outage = Object.assign(new Error("GitHub GET /repos/acme/demo/issues/1: 503 unavailable"), { status: 503 });
    tracker.issueErrors.push(outage, outage, new Error("fetch failed"));
    await engine.intake([mention(REPO, 1, 11)]);
    for (let i = 0; i < 3; i++) {
      await settle(2);
      const task = engine.task(`${REPO}#1`)!;
      expect(task).toMatchObject({ stage: "queued", failures: 0, transientFailures: i + 1 });
      clock.t += 10 * 60_000;
    }
    await settle();
    const done = engine.task(`${REPO}#1`)!;
    expect(done).toMatchObject({ stage: "waiting", failures: 0 });
    expect(done.transientFailures).toBeUndefined();
  });

  it("continues on the same session when a request arrives mid-turn", async () => {
    const holder: { engine?: Engine } = {};
    const { engine, driver, settle } = setup(async ({ cwd, n }) => {
      if (n === 1) {
        await holder.engine!.intake([mention(REPO, 1, 12, "@tack also add bye.txt")]);
        commitFile(cwd, "hello.txt", "hello\n");
        return { status: "completed", answer: result("ready", "hello") };
      }
      commitFile(cwd, "bye.txt", "bye\n");
      return { status: "completed", answer: result("ready", "hello and bye") };
    });
    holder.engine = engine;
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    expect(driver.opened).toHaveLength(1);
    expect(driver.prompts[1]).toContain("also add bye.txt");
    expect(engine.task(`${REPO}#1`)!.summary).toBe("hello and bye");
  });

  it("asks for the result block when a turn ends without one", async () => {
    const { engine, driver, settle } = setup(({ cwd, n }) => {
      if (n === 1) return { status: "completed", answer: "I looked around." };
      commitFile(cwd, "hello.txt", "hello\n");
      return { status: "completed", answer: result("ready", "done") };
    });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    expect(driver.prompts[1]).toContain("<tack-result>");
    expect(engine.task(`${REPO}#1`)!.stage).toBe("waiting");
  });
});

describe("engine: failures, stalls and restarts", () => {
  it("backs off after a failure, then blocks after maxAttempts and says so", async () => {
    const { tracker, engine, settle, clock } = setup(() => ({ status: "failed", error: "model overloaded" }));
    await engine.intake([mention(REPO, 1, 11)]);
    await settle(1);
    let task = engine.task(`${REPO}#1`)!;
    expect(task.stage).toBe("queued");
    expect(task.failures).toBe(1);
    expect(task.nextRunAt).toBe(clock.t + 10_000);
    expect(task.pending).toEqual(["comment:11"]); // the request is kept for the retry
    await settle(2);
    expect(engine.task(`${REPO}#1`)!.attempts).toBe(1); // not due yet
    clock.t += 10_000;
    await settle();
    task = engine.task(`${REPO}#1`)!;
    expect(task.stage).toBe("blocked");
    expect(tracker.comments().at(-1)).toContain("model overloaded");
    // A new mention from a person unblocks it.
    await engine.intake([mention(REPO, 1, 12, "@tack try again")]);
    expect(engine.task(`${REPO}#1`)!.stage).toBe("queued");
  });

  it("interrupts a silent worker and retries", async () => {
    const { engine, settle, clock } = setup(({ spec }) => new Promise((resolve) => spec.signal.addEventListener("abort", () => resolve({ status: "interrupted" }))), { config: { stallTimeoutMs: 5_000 } });
    await engine.intake([mention(REPO, 1, 11)]);
    await engine.tick(); // dispatched; the worker hangs
    await new Promise((r) => setTimeout(r, 300));
    clock.t += 6_000;
    await engine.tick(); // stall check aborts it
    await engine.idle();
    const task = engine.task(`${REPO}#1`)!;
    expect(task.history.at(-1)!.outcome).toBe("stalled");
    expect(task.stage).toBe("queued");
    void settle;
  });

  it("starts paused whenever the deployment says so, and otherwise keeps the last pause or resume", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "superagent-state-"));
    const path = join(stateDir, "state.json");
    const first = setup(writesHello, { stateDir, store: new FileStore(path) });
    await first.engine.start();
    await first.engine.intake([mention(REPO, 1, 11)]);
    await first.engine.setPaused(true);
    await first.engine.stop();

    const kept = setup(writesHello, { stateDir, store: new FileStore(path) });
    await kept.engine.start();
    expect(kept.engine.paused).toBe(true); // paused from the panel survives a restart
    await kept.engine.setPaused(false);
    await kept.engine.stop();

    const forced = setup(writesHello, { stateDir, store: new FileStore(path), config: { paused: true } });
    await forced.engine.start();
    expect(forced.engine.paused).toBe(true); // a task exists, and the deployment switch still wins
    await forced.settle();
    expect(forced.driver.opened).toHaveLength(0);
    await forced.engine.stop();
  });

  it("re-queues work that was running when the host stopped, with a note, and resumes the session", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "superagent-state-"));
    const path = join(stateDir, "state.json");
    const first = setup(({ spec }) => new Promise((resolve) => spec.signal.addEventListener("abort", () => resolve({ status: "interrupted" }))), { stateDir });
    await first.engine.intake([mention(REPO, 1, 11)]);
    await first.engine.tick();
    await new Promise((r) => setTimeout(r, 300));
    await first.engine.stop();
    expect(JSON.parse(readFileSync(path, "utf8")).tasks[`${REPO}#1`].stage).toBe("running");

    const second = setup(writesHello, { stateDir, store: new FileStore(path) });
    await second.engine.start();
    expect(second.engine.task(`${REPO}#1`)!.stage).toBe("queued");
    await second.settle();
    expect(second.driver.opened[0]!.resume).toBe("sess-1");
    expect(second.driver.prompts[0]).toContain("orchestrator restarted");
    expect(second.engine.task(`${REPO}#1`)!.stage).toBe("waiting");
  });

  it("retries GitHub writes with backoff, in order", async () => {
    const { tracker, engine, settle, clock } = setup(({ cwd }) => {
      commitFile(cwd, "hello.txt", "hello\n");
      return { status: "completed", answer: result("ready", "ok") };
    });
    tracker.failComments = true;
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    expect(engine.snapshot().effects.pending).toBe(1);
    tracker.failComments = false;
    clock.t += 60_000;
    await settle(1);
    expect(engine.snapshot().effects.pending).toBe(0);
    expect(tracker.comments()).toHaveLength(1);
  });
});

describe("engine: WORKFLOW.md", () => {
  it("takes over a labeled pull request (an autodev handoff) on its own branch", async () => {
    const { tracker, engine, driver, remote, settle } = setup(writesHello);
    const seed = mkdtempSync(join(tmpdir(), "superagent-handoff-"));
    git(seed, "clone", "-q", remote, ".");
    git(seed, "checkout", "-q", "-b", "autodev/df-mp2");
    commitFile(seed, "dfmp2.txt", "kernel\n");
    git(seed, "push", "-q", "origin", "autodev/df-mp2");
    tracker.addIssue(REPO, 7, { isPr: true, title: "autodev: DF-MP2", headRef: "autodev/df-mp2", baseRef: "main", headPushable: true, labels: ["tack"] });
    expect(await engine.intake([{ id: "labeled:7", source: "webhook", kind: "labeled", repo: REPO, number: 7, isPr: true, actor: "alice", receivedAt: 0 }])).toEqual(["stored"]);
    await settle();
    expect(driver.prompts[0]).toContain("This pull request was handed to you");
    expect(git(remote, "show", "autodev/df-mp2:hello.txt")).toBe("hello");
    expect(tracker.calls.filter((c) => c.kind === "pr")).toHaveLength(0);
  });

  it("uses the repository's prompt, hooks and driver", async () => {
    const workflow = `---
agent:
  driver: claude
  max_turns: 3
workspace:
  hooks:
    after_create: echo created > .created-marker
    before_run: echo "$SUPERAGENT_TASK" > .before-run
---
Custom prompt for {{ repo }} #{{ issue.number }} on {{ branch }}.
{% for r in requests %}{{ r.body }}{% endfor %}
End with <tack-result>.`;
    const { engine, driver, settle } = setup(({ cwd }) => {
      expect(readFileSync(join(cwd, ".created-marker"), "utf8").trim()).toBe("created");
      expect(readFileSync(join(cwd, ".before-run"), "utf8").trim()).toBe(`${REPO}#1`);
      writeFileSync(join(cwd, "hello.txt"), "hi\n"); // left uncommitted: the orchestrator commits it
      return { status: "completed", answer: result("ready", "ok") };
    }, { files: { "WORKFLOW.md": workflow, ".gitignore": ".created-marker\n.before-run\n" } });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    expect(driver.prompts[0]).toBe(`Custom prompt for ${REPO} #1 on tack/1-add-hello-file.\n@tack please add hello.txt\nEnd with <tack-result>.`);
    const task = engine.task(`${REPO}#1`)!;
    expect(task.driver).toBe("claude");
    expect(task.stage).toBe("waiting");
    expect(git(task.workspace!, "log", "-1", "--format=%s")).toBe("Resolve #1");
  });

  it("lets a comment pick the worker", async () => {
    const { engine, settle } = setup(writesHello, { files: { "WORKFLOW.md": "---\nagent:\n  driver: codex\n---\n" } });
    await engine.intake([mention(REPO, 1, 11, "@tack /claude add hello")]);
    await settle();
    expect(engine.task(`${REPO}#1`)!.driver).toBe("claude");
  });
});

describe("engine: records in the repository's workspace", () => {
  it("checks out under the workspace and records each attempt as an execution of the task's run", async () => {
    const root = mkdtempSync(join(tmpdir(), "superagent-ws-"));
    const { engine, settle } = setup(writesHello, { root });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const task = engine.task(`${REPO}#1`)!;
    expect(task.stage).toBe("waiting");
    expect(task.workspace).toBe(join(root, "projects", "superagent", "work", "acme__demo", "1"));
    const run = join(root, "projects", "superagent", "experiments", "acme-demo", "runs", "number=1");
    const execution = JSON.parse(readFileSync(join(run, "executions", "e01", "execution.json"), "utf8")) as Record<string, unknown>;
    expect(execution).toMatchObject({ status: "succeeded", executor: { plugin: "@tack/superagent", task: `${REPO}#1`, attempt: 1 } });
    const journal = JSON.parse(readFileSync(join(run, "executions", "e01", "workflow.json"), "utf8")) as { task_configs: { task_id: string; status: string }[] };
    expect(journal.task_configs.map((entry) => [entry.task_id, entry.status])).toEqual([["checkout", "completed"], ["worker", "completed"], ["result", "completed"]]);
    expect(readDoc(join(run, "knowledges", "summary.md"))!.body).toContain("Added hello.txt and checked it.");
    expect(readDoc(join(root, "index.md"))!.record.type).toBe("workspace.root");
  });

  it("picks the DSH workspace cloned from the repository, else the first usable one", () => {
    const clone = mkdtempSync(join(tmpdir(), "superagent-clone-"));
    git(clone, "init", "-q");
    git(clone, "remote", "add", "origin", "git@github.com:Acme/Demo.git");
    const other = mkdtempSync(join(tmpdir(), "superagent-other-"));
    const owned = mkdtempSync(join(tmpdir(), "superagent-owned-"));
    writeFileSync(join(owned, "index.md"), "# a project's own index\n");
    expect(gitRemotes(clone)).toEqual(["acme/demo"]);
    expect(repoWorkspace(REPO, [owned, other, clone])).toBe(clone);
    expect(repoWorkspace("acme/else", [owned, other, clone])).toBe(other);
    expect(repoWorkspace("acme/else", [owned])).toBeUndefined();
    // Records in a checkout stay out of its git status.
    repoHome(clone, REPO);
    expect(readFileSync(join(clone, ".git", "info", "exclude"), "utf8")).toContain("/projects/");
    expect(git(clone, "status", "--porcelain")).toBe("");
  });
});
