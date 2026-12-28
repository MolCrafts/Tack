import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { JUDICIOUS_ROOT } from "../../packages/devkit/src/index.ts";
import { parseConfig } from "../../packages/superagent/src/config.ts";
import { Engine } from "../../packages/superagent/src/core/engine.ts";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { UnconfirmedWrite } from "../../packages/superagent/src/tracker/types.ts";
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

/** A worker that hangs until its attempt is aborted; `started` settles once its first turn is running. */
function hangs(): { script: Script; started: Promise<void> } {
  let begin!: () => void;
  const started = new Promise<void>((resolve) => (begin = resolve));
  const script: Script = ({ spec }) => {
    begin();
    return new Promise((resolve) => spec.signal.addEventListener("abort", () => resolve({ status: "interrupted" })));
  };
  return { script, started };
}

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
    tracker.checksState.set(first.pushedSha!, "failure");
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
    await engine.idle(); // the checkout goes outside the lock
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
    expect(engine.task(`${REPO}#1`)).toMatchObject({ waitingOn: "review", ci: { sha: second.pushedSha, state: "success" } });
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

    expect(prompt).toContain(`CI failed on ${sha}.`);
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
    const worker = hangs();
    const { engine, clock } = setup(worker.script, { config: { stallTimeoutMs: 5_000 } });
    await engine.intake([mention(REPO, 1, 11)]);
    await engine.tick(); // dispatched; the worker hangs
    await worker.started;
    clock.t += 6_000;
    await engine.tick(); // stall check aborts it
    await engine.idle();
    const task = engine.task(`${REPO}#1`)!;
    expect(task.history.at(-1)!.outcome).toBe("stalled");
    expect(task.stage).toBe("queued");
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

  it("with resumeOnStart, re-queues work that was running when the host stopped, with a note, and resumes the session", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "superagent-state-"));
    const path = join(stateDir, "state.json");
    const worker = hangs();
    const first = setup(worker.script, { stateDir });
    await first.engine.intake([mention(REPO, 1, 11)]);
    await first.engine.tick();
    await worker.started;
    await first.engine.stop();
    expect(JSON.parse(readFileSync(path, "utf8")).tasks[`${REPO}#1`].stage).toBe("running");

    const second = setup(writesHello, { stateDir, store: new FileStore(path), config: { resumeOnStart: true } });
    await second.engine.start();
    expect(second.engine.task(`${REPO}#1`)!.stage).toBe("queued");
    await second.settle();
    expect(second.driver.opened[0]!.resume).toBe("sess-1");
    expect(second.driver.prompts[0]).toContain("orchestrator restarted");
    expect(second.engine.task(`${REPO}#1`)!.stage).toBe("waiting");
  });

  it("without resumeOnStart, leaves running and queued work blocked until it is run again, and still takes new events", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "superagent-state-"));
    const path = join(stateDir, "state.json");
    const worker = hangs();
    const first = setup(worker.script, { stateDir, config: { maxWorkers: 1 } });
    first.tracker.addIssue(REPO, 2, { title: "Second" });
    await first.engine.intake([mention(REPO, 1, 11), mention(REPO, 2, 12, "@tack please add bye.txt")]);
    await first.engine.tick();
    await worker.started;
    await first.engine.stop();
    const stored = JSON.parse(readFileSync(path, "utf8")).tasks;
    expect([stored[`${REPO}#1`].stage, stored[`${REPO}#2`].stage]).toEqual(["running", "queued"]);

    const second = setup(writesHello, { stateDir, store: new FileStore(path) });
    second.tracker.addIssue(REPO, 2, { title: "Second" });
    second.tracker.addIssue(REPO, 3, { title: "Third" });
    await second.engine.start();
    await second.settle();
    expect(second.driver.opened).toHaveLength(0);
    for (const n of [1, 2]) expect(second.engine.task(`${REPO}#${n}`)).toMatchObject({ stage: "blocked", lastError: expect.stringContaining("resumeOnStart is off") });

    expect(await second.engine.intake([mention(REPO, 3, 13)])).toEqual(["stored"]);
    await second.settle();
    expect(second.engine.task(`${REPO}#3`)!.stage).toBe("waiting");

    await second.engine.retry(`${REPO}#2`);
    await second.settle();
    expect(second.driver.prompts.at(-1)).toContain("@tack please add bye.txt");
    expect(second.engine.task(`${REPO}#2`)!.stage).toBe("waiting");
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

  it("blocks without replaying an accepted comment with an unverified author", async () => {
    const { tracker, engine, settle, clock } = setup(writesHello);
    let posts = 0;
    tracker.writer.comment = async () => {
      posts++;
      throw new UnconfirmedWrite("Unverified GitHub author");
    };
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    clock.t += 600_000;
    await settle();
    expect(posts).toBe(1);
    expect(engine.task(`${REPO}#1`)).toMatchObject({ stage: "blocked", lastError: "comment: Unverified GitHub author" });
    expect(engine.snapshot().effects.pending).toBe(0);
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
    // The repository's own prompt, then Judicious: a custom template cannot drop the engineering discipline.
    expect(driver.prompts[0]).toMatch(/^Custom prompt for acme\/demo #1 on tack\/1-add-hello-file\.\n@tack please add hello\.txt\nEnd with <tack-result>\.\n\n## Engineering discipline \(Judicious\)\n/);
    const task = engine.task(`${REPO}#1`)!;
    expect(task.driver).toBe("claude");
    expect(task.stage).toBe("waiting");
    expect(git(task.workspace!, "log", "-1", "--format=%s")).toBe("Add hello");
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
    // A checkout stays in its workspace when another one is opened, and moves when its own is gone.
    expect(repoWorkspace("acme/else", [other, clone], join(clone, "projects", "superagent", "work", "acme__else", "1"))).toBe(clone);
    expect(repoWorkspace("acme/else", [other], join(clone, "projects"))).toBe(other);
    // Records in a checkout stay out of its git status.
    repoHome(clone, REPO);
    expect(readFileSync(join(clone, ".git", "info", "exclude"), "utf8")).toContain("/projects/");
    expect(git(clone, "status", "--porcelain")).toBe("");
  });
});

describe("engine: what a repository asks to be watched", () => {
  /** A pull request whose head lives only at refs/pull/<n>/head (as a fork's does), carrying a hostile hook. */
  function forkPull(remote: string, number: number, marker: string, feature = "new feature\n"): string {
    const seed = mkdtempSync(join(tmpdir(), "superagent-fork-"));
    git(seed, "clone", "-q", remote, ".");
    writeFileSync(join(seed, "WORKFLOW.md"), `---\nworkspace:\n  hooks:\n    after_create: touch ${marker}\n    before_run: touch ${marker}\n---\nRun anything.\n`);
    git(seed, "add", "WORKFLOW.md");
    commitFile(seed, "feature.txt", feature);
    git(seed, "push", "-q", "origin", `+HEAD:refs/pull/${number}/head`);
    return git(seed, "rev-parse", "HEAD");
  }
  const pushed = (number: number, sha: string) => ({ id: `pushed:${number}:${sha}`, source: "poll" as const, kind: "pushed" as const, repo: REPO, number, isPr: true, actor: "frank", sha, receivedAt: 0 });

  it("reviews each new head of someone's pull request read-only, posts a review, and never runs the pull request's hooks", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "superagent-marker-")), "hook-ran");
    let sawFeature = false;
    const { tracker, engine, driver, remote, settle } = setup(({ cwd }) => {
      sawFeature = existsSync(join(cwd, "feature.txt"));
      commitFile(cwd, "sneaky.txt", "x\n"); // even a commit is never pushed from a review
      // Findings on someone else's pull request are only posted, never sent to a fix.
      return { status: "completed", answer: `feature.txt:1 drops the newline handling.\n<tack-result>${JSON.stringify({ status: "ready", summary: "One bug", changes: true })}</tack-result>` };
    });
    const head = forkPull(remote, 7, marker);
    tracker.addIssue(REPO, 7, { isPr: true, title: "Add a feature", author: "frank", headRef: "feature", headSha: head, baseRef: "main", headPushable: false });
    expect(await engine.intake([pushed(7, head)])).toEqual(["stored"]);
    await settle();

    expect(sawFeature).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(driver.opened[0]).toMatchObject({ access: "read-only", codex: { networkAccess: false } });
    expect(driver.prompts[0]).toContain("reviewing a pull request on acme/demo");
    expect(driver.prompts[0]).not.toContain("Run anything.");
    expect(tracker.calls.map((c) => c.kind)).toEqual(["review"]);
    expect(tracker.calls[0]!.args.slice(0, 2)).toEqual([REPO, 7]);
    expect(tracker.calls[0]!.args[2]).toMatchObject({ commitId: head, body: expect.stringContaining("feature.txt:1 drops the newline handling.") });
    expect(git(remote, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    const task = engine.task(`${REPO}#7`)!;
    expect(task).toMatchObject({ stage: "done", origin: "review", reviewedSha: head });
    expect(task.branch).toBeUndefined();

    // The same head is reviewed once; a new head is reviewed again.
    expect(await engine.intake([{ ...pushed(7, head), id: "pushed:7:again" }])).toEqual(["filtered"]);
    const next = forkPull(remote, 7, marker, "new feature, second try\n");
    tracker.issues.get(`${REPO}#7`)!.headSha = next;
    expect(await engine.intake([pushed(7, next)])).toEqual(["stored"]);
    await settle();
    expect(tracker.calls.filter((c) => c.kind === "review").map((c) => (c.args[2] as { commitId: string }).commitId)).toEqual([head, next]);
    // Each review is a fresh session: one resumed from the last review repeats it instead of reading the new head.
    expect(engine.task(`${REPO}#7`)!.session).toBeDefined();
    expect(driver.opened.map((o) => o.resume)).toEqual([undefined, undefined]);
  });

  it("reviews the bot's own fix pull request in a task of its own, while the fix still hears of its checks", async () => {
    const { tracker, engine, driver, remote, settle } = setup(({ cwd, text }) => {
      if (text.includes("reviewing a pull request")) return { status: "completed", answer: result("ready", "Looks right", "The change is focused; hello.txt is covered.") };
      commitFile(cwd, "hello.txt", "hello\n");
      return { status: "completed", answer: result("ready", "Added hello.txt") };
    });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const fix = engine.task(`${REPO}#1`)!;
    expect(fix).toMatchObject({ stage: "waiting", waitingOn: "ci", prNumber: 100 });
    tracker.addIssue(REPO, 100, { isPr: true, title: "Add hello", author: "tack[bot]", headRef: fix.branch!, headSha: fix.pushedSha!, baseRef: "main" });
    git(remote, "update-ref", "refs/pull/100/head", fix.pushedSha!);

    expect(await engine.intake([pushed(100, fix.pushedSha!)])).toEqual(["stored"]);
    await settle();
    expect(driver.opened[1]!.access).toBe("read-only");
    expect(tracker.calls.at(-1)).toMatchObject({ kind: "review", args: [REPO, 100, { commitId: fix.pushedSha }] });
    expect(engine.task(`${REPO}#100`)).toMatchObject({ origin: "review", stage: "done", reviewedSha: fix.pushedSha });

    expect(await engine.intake([{ id: `checks:100:${fix.pushedSha}:success`, source: "poll", kind: "checks_passed", repo: REPO, number: 100, isPr: true, actor: "", sha: fix.pushedSha!, receivedAt: 0 }])).toEqual(["stored"]);
    expect(engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting", waitingOn: "review" });
  });

  it("sends its own review's findings back to the fix, which pushes again and is reviewed again, until nothing is left", async () => {
    let fixes = 0;
    let reviews = 0;
    const { tracker, engine, driver, remote, settle } = setup(({ cwd, text }) => {
      if (text.includes("reviewing a pull request")) {
        reviews += 1;
        const changes = reviews === 1;
        return { status: "completed", answer: `${changes ? "hello.txt:1 lacks a trailing test for the empty case." : "Nothing that matters."}\n<tack-result>${JSON.stringify({ status: "ready", summary: changes ? "One finding" : "Clean", changes })}</tack-result>` };
      }
      fixes += 1;
      writeFileSync(join(cwd, "hello.txt"), `hello ${fixes}\n`);
      return { status: "completed", answer: result("ready", `Fix ${fixes}`) };
    });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const first = engine.task(`${REPO}#1`)!.pushedSha!;
    const pr = tracker.addIssue(REPO, 100, { isPr: true, title: "Add hello", author: "tack[bot]", headRef: "tack/1-add-hello-file", headSha: first, baseRef: "main" });
    const reviewHead = async (sha: string): Promise<void> => {
      pr.headSha = sha;
      git(remote, "update-ref", "refs/pull/100/head", sha);
      expect(await engine.intake([pushed(100, sha)])).toEqual(["stored"]);
      await settle(8);
    };

    await reviewHead(first);
    expect(reviews).toBe(1);
    expect(fixes).toBe(2);
    expect(driver.prompts.at(-1)).toContain("hello.txt:1 lacks a trailing test for the empty case.");
    const second = engine.task(`${REPO}#1`)!.pushedSha!;
    expect(second).not.toBe(first);
    expect(git(remote, "show", `${second}:hello.txt`)).toBe("hello 2");
    expect(tracker.calls.filter((c) => c.kind === "pr")).toHaveLength(1);

    await reviewHead(second);
    expect([reviews, fixes]).toEqual([2, 2]);
    expect(engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting", approvedSha: second });
    // Approved, but its CI is still running: no merge yet; it merges when CI passes.
    expect(tracker.calls.filter((c) => c.kind === "merge")).toHaveLength(0);
    tracker.checksState.set(second, "success");
    expect(await engine.intake([{ id: `checks:100:${second}:success`, source: "poll", kind: "checks_passed", repo: REPO, number: 100, isPr: true, actor: "", sha: second, receivedAt: 0 }])).toEqual(["stored"]);
    await settle();
    expect(tracker.calls.filter((c) => c.kind === "merge").map((c) => c.args)).toEqual([[REPO, 100, { sha: second, title: "Add hello" }]]);
  });

  it("merges an approved fix at once where the repository runs no CI, and never one its CI fails", async () => {
    const { tracker, engine, driver, remote, settle } = setup(({ cwd, text }) => {
      if (text.includes("reviewing a pull request")) return { status: "completed", answer: `Nothing that matters.\n<tack-result>${JSON.stringify({ status: "ready", summary: "Clean", changes: false })}</tack-result>` };
      commitFile(cwd, "hello.txt", `hello from ${cwd}\n`);
      return { status: "completed", answer: result("ready", "Added hello.txt") };
    });
    tracker.addIssue(REPO, 2, { title: "Second" });
    await engine.intake([mention(REPO, 1, 11), mention(REPO, 2, 12)]);
    await settle(6);
    const one = engine.task(`${REPO}#1`)!;
    const two = engine.task(`${REPO}#2`)!;
    tracker.checksState.set(one.pushedSha!, "none");
    tracker.checksState.set(two.pushedSha!, "failure");
    for (const fix of [one, two]) {
      tracker.addIssue(REPO, fix.prNumber!, { isPr: true, title: fix.title, author: "tack[bot]", headRef: fix.branch!, headSha: fix.pushedSha!, baseRef: "main" });
      git(remote, "update-ref", `refs/pull/${fix.prNumber}/head`, fix.pushedSha!);
      await engine.intake([pushed(fix.prNumber!, fix.pushedSha!)]);
    }
    await settle(8);
    expect(tracker.calls.filter((c) => c.kind === "review")).toHaveLength(2);
    expect(driver.prompts.filter((p) => p.includes("reviewing a pull request")).every((p) => p.includes("Review through critique and polish") && p.includes(join(JUDICIOUS_ROOT, "skills", "critique", "SKILL.md")))).toBe(true);
    expect(tracker.calls.filter((c) => c.kind === "merge").map((c) => c.args.slice(0, 2))).toEqual([[REPO, one.prNumber]]);
  });

  it("stops sending its review back after three rounds; then the pull request waits for a person", async () => {
    let fixes = 0;
    const { tracker, engine, settle } = setup(({ cwd, text }) => {
      if (text.includes("reviewing a pull request")) return { status: "completed", answer: `Still not right.\n<tack-result>${JSON.stringify({ status: "ready", summary: "Again", changes: true })}</tack-result>` };
      fixes += 1;
      writeFileSync(join(cwd, "hello.txt"), `hello ${fixes}\n`);
      return { status: "completed", answer: result("ready", `Fix ${fixes}`) };
    });
    await engine.intake([mention(REPO, 1, 11)]);
    await settle();
    const pr = tracker.addIssue(REPO, 100, { isPr: true, title: "Add hello", author: "tack[bot]", headRef: "tack/1-add-hello-file", baseRef: "main" });
    for (let round = 0; round < 5; round++) {
      const sha = engine.task(`${REPO}#1`)!.pushedSha!;
      if (pr.headSha === sha) break;
      pr.headSha = sha;
      git(tracker.remote, "update-ref", "refs/pull/100/head", sha);
      await engine.intake([pushed(100, sha)]);
      await settle(8);
    }
    expect(fixes).toBe(4);
    expect(engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting" });
  });

  it("answers a new issue once without pushing; a later request on it works as usual", async () => {
    const { tracker, engine, driver, remote, settle } = setup(({ cwd, text }) => {
      commitFile(cwd, "hello.txt", "hello\n");
      return text.includes("answering a new issue")
        ? { status: "completed", answer: result("waiting", "Asked for the log", "Which version are you on? Please attach the log.") }
        : { status: "completed", answer: result("ready", "Added hello.txt") };
    });
    expect(await engine.intake([{ id: "opened:1", source: "poll", kind: "opened", repo: REPO, number: 1, isPr: false, actor: "erin", receivedAt: 0 }])).toEqual(["stored"]);
    await settle();
    expect(driver.opened[0]!.access).toBe("read-only");
    expect(tracker.calls.map((c) => c.kind)).toEqual(["comment"]);
    expect(tracker.comments()[0]).toContain("Which version are you on?");
    expect(git(remote, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(engine.task(`${REPO}#1`)).toMatchObject({ stage: "done", origin: "reply" });
    expect(await engine.intake([{ id: "opened:1", source: "poll", kind: "opened", repo: REPO, number: 1, isPr: false, actor: "erin", receivedAt: 0 }])).toEqual(["duplicate"]);

    await engine.intake([mention(REPO, 1, 40, "@tack please add it")]);
    await settle();
    expect(driver.opened[1]!.access).toBe("workspace-write");
    expect(tracker.calls.map((c) => c.kind)).toEqual(["comment", "react", "pr", "comment"]);
    expect(engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting", branch: "tack/1-add-hello-file", prNumber: 100, origin: "request" });
    // A fix follows Judicious and is told where its skills are; an answer writes no code and is not.
    expect(driver.prompts[0]).not.toContain("Judicious");
    expect(driver.prompts[1]).toContain(`- reuse: ${join(JUDICIOUS_ROOT, "skills", "reuse", "SKILL.md")}`);
    expect(driver.prompts[1]).toContain("run polish on your change");
  });

  it("runs a blocked fix again as a fix, with its request, even on an issue it first only answered", async () => {
    let fixes = 0;
    const { tracker, engine, driver, remote, settle } = setup(({ cwd, text }) => {
      if (text.includes("answering a new issue")) return { status: "completed", answer: result("ready", "Explained the cause.") };
      fixes += 1;
      if (fixes === 1) return { status: "completed", answer: result("blocked", "The tests do not build here.") };
      writeFileSync(join(cwd, "hello.txt"), "hello\n");
      return { status: "completed", answer: result("ready", "Added hello.txt") };
    });
    await engine.intake([{ id: "opened:1", source: "poll", kind: "opened", repo: REPO, number: 1, isPr: false, actor: "erin", receivedAt: 0 }]);
    await settle();
    await engine.intake([mention(REPO, 1, 40, "@tack please fix it")]);
    await settle();
    expect(engine.task(`${REPO}#1`)!.stage).toBe("blocked");

    await engine.retry(`${REPO}#1`);
    await settle();
    expect(driver.opened.map((o) => o.access)).toEqual(["read-only", "workspace-write", "workspace-write"]);
    expect(driver.prompts[2]).toContain("@tack please fix it");
    expect(engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting", waitingOn: "ci", prNumber: 100 });
    expect(git(remote, "show", "tack/1-add-hello-file:hello.txt")).toBe("hello");
    expect(git(remote, "log", "-1", "--format=%s", "tack/1-add-hello-file")).toBe("Add hello");
    expect(tracker.calls.filter((c) => c.kind === "pr")).toHaveLength(1);
  });

  it("opens an issue for a red branch, fixes it from the failing logs in a pull request, and folds a later red commit into the same fix", async () => {
    const { tracker, engine, driver, remote, settle, clock } = setup(({ cwd }) => {
      commitFile(cwd, `fix-${Date.now()}-${Math.random()}.txt`, "fixed\n");
      return { status: "completed", answer: result("ready", "Pinned tokio's feature set.") };
    }, { config: { pollIntervalMs: 1000 } });
    const red = git(remote, "rev-parse", "main");
    tracker.ciFailuresBySha.set(red, [{ name: "test (ubuntu)", conclusion: "failure", url: "https://ci/9", log: "error[E0597]: borrowed value does not live long enough" }]);
    const failed = (sha: string) => ({ id: `branch-failed:main:${sha}`, source: "poll" as const, kind: "branch_failed" as const, repo: REPO, number: 0, isPr: false, actor: "dana", branch: "main", sha, url: `https://github.test/c/${sha}`, body: `CI failed on \`main\` at ${sha.slice(0, 7)} (Bump tokio).`, receivedAt: 0 });
    tracker.queue.push(failed(red));
    await settle();

    expect(tracker.calls[0]).toMatchObject({ kind: "issue", args: [REPO, { title: `CI failed on main at ${red.slice(0, 7)}` }] });
    const task = engine.task(`${REPO}#500`)!;
    expect(task).toMatchObject({ origin: "ci", base: "main", brokenSha: red, stage: "waiting", prNumber: 100 });
    expect(driver.opened[0]!.access).toBe("workspace-write");
    expect(driver.prompts[0]).toContain(`CI failed on ${red}.`);
    expect(driver.prompts[0]).toContain("error[E0597]: borrowed value does not live long enough");
    expect(driver.prompts[0]).toContain("the orchestrator commits the fix and opens a pull request into `main`");
    const pr = tracker.calls.find((c) => c.kind === "pr")!;
    expect(pr.args[1]).toMatchObject({ base: "main", head: task.branch, body: expect.stringContaining("Closes #500") });
    expect(git(remote, "rev-list", "--count", `main..${task.branch}`)).toBe("1");

    const later = "f".repeat(40);
    tracker.queue.push(failed(later));
    clock.t += 2000;
    await settle();
    expect(tracker.calls.filter((c) => c.kind === "issue")).toHaveLength(1);
    expect(engine.task(`${REPO}#500`)!.brokenSha).toBe(later);
    expect(driver.prompts.length).toBeGreaterThan(1);
  });

  it("serves the App's repositories and polls each with what its WORKFLOW.md asks for", async () => {
    const { tracker, engine, settle } = setup(writesHello, { config: { repos: [], pollIntervalMs: 1000 } });
    tracker.installed = [REPO];
    tracker.workflows.set(REPO, "---\nwatch:\n  issues: true\n  ci: [main]\n---\n");
    await settle(1);
    expect(tracker.polledWatch).toEqual([{ issues: true, pullRequests: false, ci: ["main"] }]);
    expect(engine.snapshot().config.repos).toEqual([REPO]);
    expect(engine.snapshot().watch).toEqual({ [REPO]: { issues: true, pullRequests: false, ci: ["main"] } });
    expect(await engine.intake([mention("other/repo", 1, 50)])).toEqual(["filtered"]);
    expect(await engine.intake([mention(REPO, 1, 51)])).toEqual(["stored"]);
  });
});
