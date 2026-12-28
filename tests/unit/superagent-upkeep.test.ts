/**
 * What the superagent does over months rather than in one task: checkouts go
 * when a task is over, hooks and removals hold nobody up, the store is written
 * only when there is news and does not grow for ever, and the shell's question
 * stays cheap.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle } from "../../packages/superagent/src/api/http.ts";
import { parseConfig } from "../../packages/superagent/src/config.ts";
import { Engine } from "../../packages/superagent/src/core/engine.ts";
import type { Task } from "../../packages/superagent/src/core/model.ts";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { TEARDOWN } from "../../packages/devkit/src/index.ts";
import { SessionBinder } from "../../packages/superagent/src/sessions.ts";
import { Workspaces } from "../../packages/superagent/src/workspace/workspaces.ts";
import { FakeDriver, FakeTracker, git, mention, result, upstream, type Script } from "../superagent-fakes.ts";

const REPO = "acme/demo";
const DAY = 24 * 3600_000;
const daemons: number[] = [];
afterEach(() => {
  for (const pid of daemons.splice(0)) process.kill(pid, "SIGKILL");
});

const says = (status: "ready" | "waiting" | "blocked"): Script => () => ({ status: "completed", answer: result(status, "done with it") });

function setup(script: Script, opts: { hooks?: string; config?: Record<string, unknown> } = {}) {
  const remote = upstream(opts.hooks === undefined ? {} : { "WORKFLOW.md": `---\nworkspace:\n  hooks:\n${opts.hooks}\n---\nDo it.\n` });
  const tracker = new FakeTracker(remote);
  tracker.addIssue(REPO, 1);
  tracker.addIssue(REPO, 2);
  const stateDir = mkdtempSync(join(tmpdir(), "superagent-upkeep-"));
  const clock = { t: 1000 * DAY };
  const store = new FileStore(join(stateDir, "state.json"));
  const driver = new FakeDriver(script);
  const engine = new Engine({
    config: parseConfig({ stateDir, repos: [REPO], pollIntervalMs: 0, reconcileMs: 60_000, maxAttempts: 2, ...opts.config }),
    store, tracker, workspaces: new Workspaces(stateDir, tracker), drivers: { codex: driver, claude: driver }, now: () => clock.t,
  });
  const settle = async (passes = 4): Promise<void> => {
    for (let i = 0; i < passes; i++) {
      await engine.tick();
      await engine.idle();
    }
  };
  const checkout = (number: number) => join(stateDir, "work", "acme__demo", String(number));
  return { remote, tracker, engine, driver, store, stateDir, clock, settle, checkout };
}

const took = async (work: Promise<unknown>): Promise<number> => {
  const start = Date.now();
  await work;
  return Date.now() - start;
};

describe("checkouts", () => {
  it("a review's goes when the review is posted, without running the pull request's hooks", async () => {
    const t = setup(says("ready"));
    const marker = join(t.stateDir, "hook-ran");
    const fork = mkdtempSync(join(tmpdir(), "superagent-fork-"));
    git(fork, "clone", "-q", t.remote, ".");
    writeFileSync(join(fork, "WORKFLOW.md"), `---\nworkspace:\n  hooks:\n    before_remove: touch ${marker}\n---\nRun anything.\n`);
    git(fork, "add", "-A");
    git(fork, "commit", "-q", "-m", "feature");
    git(fork, "push", "-q", "origin", "+HEAD:refs/pull/7/head");
    const headSha = git(fork, "rev-parse", "HEAD");
    t.tracker.addIssue(REPO, 7, { isPr: true, headRef: "feature", headSha, baseRef: "main", headPushable: false });
    await t.engine.intake([{ id: "pushed:7", source: "poll", kind: "pushed", repo: REPO, number: 7, isPr: true, actor: "frank", sha: headSha, receivedAt: 0 }]);
    await t.settle();
    expect(t.engine.task(`${REPO}#7`)).toMatchObject({ stage: "done", reviewedSha: headSha });
    expect(t.engine.task(`${REPO}#7`)!.workspace).toBeUndefined();
    expect(existsSync(t.checkout(7))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("a blocked task's stays for the next request, and goes when its issue is closed, which polling does not report", async () => {
    const t = setup(says("blocked"));
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    t.clock.t += 120_000;
    await t.settle(1);
    expect(t.engine.task(`${REPO}#1`)!.stage).toBe("blocked");
    expect(existsSync(t.checkout(1))).toBe(true);
    t.tracker.addIssue(REPO, 1, { state: "closed" });
    t.clock.t += 120_000;
    await t.settle(1);
    expect(t.engine.task(`${REPO}#1`)!.stage).toBe("done");
    expect(existsSync(t.checkout(1))).toBe(false);
  });

  it("a slow before_remove holds up neither the other tasks nor a cancel, and its own task waits for it", async () => {
    const t = setup(says("waiting"), { hooks: "    before_remove: sleep 1.5" });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(await took(t.engine.cancel(`${REPO}#1`))).toBeLessThan(1000);
    await t.engine.intake([mention(REPO, 1, 12), mention(REPO, 2, 13)]);
    await t.engine.tick();
    expect(t.engine.task(`${REPO}#2`)!.stage).toBe("running");
    expect(t.engine.task(`${REPO}#1`)!.stage).toBe("queued");
    expect(existsSync(t.checkout(1))).toBe(true);
    await t.engine.idle();
    expect(existsSync(t.checkout(1))).toBe(false);
    await t.settle();
    expect(t.engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting", workspace: t.checkout(1) });
  });

  it("a task cancelled in the middle of an attempt leaves nothing behind", async () => {
    const t = setup(({ spec }) => new Promise((resolve) => spec.signal.addEventListener("abort", () => resolve({ status: "completed", answer: result("ready", "just finished") }))));
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.engine.tick();
    while (t.driver.prompts.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await t.engine.cancel(`${REPO}#1`);
    await t.engine.idle();
    expect(t.engine.task(`${REPO}#1`)!.stage).toBe("cancelled");
    expect(existsSync(t.checkout(1))).toBe(false);
  });
});

describe("hooks", () => {
  it("cancelling a task ends the hook it is in", async () => {
    const t = setup(says("ready"), { hooks: "    before_run: touch started; sleep 20; true" });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.engine.tick();
    while (!existsSync(join(t.checkout(1), "started"))) await new Promise((resolve) => setTimeout(resolve, 20));
    await t.engine.cancel(`${REPO}#1`);
    expect(await took(t.engine.idle())).toBeLessThan(5000);
    expect(t.engine.task(`${REPO}#1`)!.stage).toBe("cancelled");
  });

  it("one that starts a daemon is over when it exits, and the daemon runs on", async () => {
    const t = setup(says("waiting"), { hooks: "    before_run: sleep 20 & echo $! > daemon.pid" });
    await t.engine.intake([mention(REPO, 1, 11)]);
    expect(await took(t.settle())).toBeLessThan(10_000);
    const pid = Number(readFileSync(join(t.checkout(1), "daemon.pid"), "utf8"));
    expect(process.kill(pid, 0)).toBe(true);
    daemons.push(pid);
    expect(t.engine.task(`${REPO}#1`)!.stage).toBe("waiting");
  });
});

describe("the store", () => {
  it("writes a poll's cursor when it brought something, and otherwise only now and then", async () => {
    const t = setup(says("waiting"), { config: { pollIntervalMs: 1000 } });
    let writes = 0;
    const set = t.store.global.set;
    t.store.global.set = async (value) => {
      writes++;
      await set(value);
    };
    await t.settle(1);
    expect(writes).toBe(1); // the first poll says where the next start begins
    for (let i = 0; i < 20; i++) {
      t.clock.t += 2000;
      await t.settle(1);
    }
    expect(t.tracker.polledShas).toHaveLength(21);
    expect(writes).toBe(1);
    t.clock.t += 11 * 60_000;
    await t.settle(1);
    expect(writes).toBe(2);
  });

  it("drops tasks that ended long ago, but none with a checkout, an open pull request or anything still to do", async () => {
    const t = setup(says("ready"));
    const old = async (number: number, extra: Partial<Task> = {}) =>
      t.store.tasks.put(`${REPO}#${number}`, { key: `${REPO}#${number}`, repo: REPO, number, isPr: false, title: "", stage: "done", driver: "codex", pending: [], notes: [], attempts: 1, failures: 0, history: [], createdAt: 0, updatedAt: t.clock.t - 100 * DAY, ...extra });
    await old(10);
    await old(11, { updatedAt: t.clock.t - 30 * DAY });
    await old(12, { stage: "blocked" });
    await old(13, { stage: "waiting", waitingOn: "human" });
    await old(14, { isPr: true, origin: "review" });
    await old(15, { prNumber: 115 });
    await old(16);
    t.tracker.addIssue(REPO, 13);
    t.tracker.addIssue(REPO, 14, { isPr: true });
    t.tracker.addIssue(REPO, 115, { isPr: true, state: "closed" });
    await t.store.effects.put("1", { id: "1", taskKey: `${REPO}#16`, seq: 1, kind: "comment", payload: {}, tries: 1, nextAt: t.clock.t + DAY });
    await t.settle(1);
    expect(t.engine.snapshot().tasks.map((task) => task.number).sort()).toEqual([11, 12, 13, 14, 16]);
  });
});

describe("the panel's questions", () => {
  it("?waiting=1 answers with the sessions that wait for a person, without building the snapshot", async () => {
    const t = setup(says("waiting"));
    await t.engine.intake([mention(REPO, 1, 11), mention(REPO, 2, 12)]);
    await t.settle();
    t.engine.snapshot = () => {
      throw new Error("not for this");
    };
    const response = await handle(t.engine, new Request("http://x/api/superagent?waiting=1"), (key) => (key === `${REPO}#1` ? "session-1" : undefined));
    expect(await response.json()).toEqual({ sessions: ["session-1"] });
  });

  it("answers for a task's session from memory, and keeps a sessions file it cannot read", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "superagent-sessions-")), "sessions.json");
    const warned: string[] = [];
    const binder = () => new SessionBinder({ path, jobs: () => undefined, exists: async () => true, open: async (task) => `session-of-${task.number}`, cancel: () => {}, warn: (message) => void warned.push(message) });
    const first = binder();
    await first.ensure({ key: "o/r#1", number: 1 } as Task);
    expect(binder().sessionOf("o/r#1")).toBe("session-of-1");
    writeFileSync(path, '{"o/r#1": "sess');
    expect(first.sessionOf("o/r#1")).toBe("session-of-1");
    const later = binder();
    expect(later.sessionOf("o/r#1")).toBeUndefined();
    await later.ensure({ key: "o/r#2", number: 2 } as Task);
    expect(readFileSync(`${path}.bad`, "utf8")).toBe('{"o/r#1": "sess');
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "o/r#2": "session-of-2" });
    expect(warned).toHaveLength(1);
  });

  it("takes a kill of its job for a cancel, and the host's own stop for none", async () => {
    const cancelled: string[] = [];
    let cancel: ((reason?: string) => void) | undefined;
    const path = join(mkdtempSync(join(tmpdir(), "superagent-sessions-")), "sessions.json");
    const jobs = { start: (spec: { run(handle: unknown): { cancel(reason?: string): void } }) => ((cancel = spec.run({ append: () => {}, updateProgress: () => {} }).cancel), "job") };
    const binder = new SessionBinder({ path, jobs: () => jobs as never, exists: async () => true, open: async () => "s", cancel: (key) => void cancelled.push(key), warn: () => {} });
    binder.begin({ key: "o/r#1", repo: "o/r", number: 1 } as Task, { n: 1, driver: "codex" } as never);
    await expect.poll(() => cancel).toBeDefined();
    for (const reason of TEARDOWN) cancel!(reason);
    expect(cancelled).toEqual([]);
    cancel!("killed");
    expect(cancelled).toEqual(["o/r#1"]);
  });
});
