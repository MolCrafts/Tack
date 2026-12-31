/**
 * The batch runner (packages/taskforge/src/batch/runner.ts) over a scripted
 * harness: how items start, retry, give up their place and end, and that
 * nothing an item does can take the process down.
 */
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Host, type Harness, type HarnessEvent, type Session, type SessionStatus, type Turn } from "../../packages/harness/src/index.ts";
import { openWorkspace } from "../../packages/lab/src/index.ts";
import { BatchRunner, itemTask, type BatchHooks, type BatchManifest } from "../../packages/taskforge/src/batch/runner.ts";
import { itemRun, itemWorkDir } from "../../packages/taskforge/src/batch/lab.ts";
import { addNotice, loadJob, markDelivered, saveJob } from "../../packages/taskforge/src/shared/jobs.ts";
import { stopOf } from "../../packages/taskforge/src/shared/stop.ts";

class FakeSession implements Session {
  readonly harness = "fake";
  readonly sent: string[] = [];
  state: SessionStatus = "idle";
  closed: { force?: boolean } | undefined;
  private listeners = new Set<(event: HarnessEvent) => void>();
  private running: ((turn: Turn) => void) | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly id: string, readonly cwd: string, readonly resumed: boolean) {}

  send(message: string): Promise<Turn> {
    this.sent.push(message);
    const run = this.queue.then(async () => {
      if (this.state === "failed" || this.state === "closed") throw new Error(`session ${this.id} is ${this.state}`);
      this.state = "running";
      this.emit({ type: "turn.start", sessionId: this.id });
      return new Promise<Turn>((resolve) => (this.running = resolve));
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  /** End the running turn. */
  end(turn: Turn, state: SessionStatus = "idle"): void {
    this.state = state;
    this.emit({ type: "turn.end", sessionId: this.id, turn });
    this.running?.(turn);
    this.running = undefined;
  }
  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  async interrupt() {}
  status() {
    return this.state;
  }
  on(listener: (event: HarnessEvent) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  async close(options: { force?: boolean } = {}) {
    if (options.force !== true) await this.queue;
    this.closed = options;
    this.state = "closed";
  }
}

const COMPLETED: Turn = { status: "completed", answer: "working on it" };
const FAILED: Turn = { status: "failed", error: "service unavailable" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const dirs: string[] = [];
const runners: BatchRunner[] = [];
const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => void unhandled.push(error);
let home: string | undefined;

beforeEach(() => {
  home = process.env.TACK_HOME;
  process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
  rs.useRealTimers();
  for (const runner of runners.splice(0)) await runner.stop();
  await settle();
  process.off("unhandledRejection", onUnhandled);
  if (home === undefined) delete process.env.TACK_HOME;
  else process.env.TACK_HOME = home;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  expect(unhandled.splice(0)).toEqual([]);
});

function setup(options: { items?: string[]; concurrency?: number; policy?: BatchManifest["policy"]; hooks?: BatchHooks } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tack-tf-runner-"));
  dirs.push(root);
  process.env.TACK_HOME = join(root, "home");
  openWorkspace(root); // else the runner would write its records to the working directory
  const manifest: BatchManifest = {
    name: "b", dir: join(root, "batch"), concurrency: options.concurrency ?? 1, controller: { harness: "fake" }, ...(options.policy !== undefined && { policy: options.policy }),
    items: (options.items ?? ["a", "b"]).map((id) => ({ id, request: {} })),
  };
  const opened: FakeSession[] = [];
  const open = (cwd: string, id: string, resumed: boolean) => {
    const session = new FakeSession(id, cwd, resumed);
    opened.push(session);
    return session;
  };
  const harness: Harness = {
    id: "fake",
    start: async (spec) => open(spec.cwd, `thread-${opened.length + 1}`, false),
    resume: async (id, spec) => open(spec.cwd, id, true),
    headless: () => {
      throw new Error("not used");
    },
  };
  const runner = new BatchRunner(manifest, options.hooks, new Host([harness]));
  runners.push(runner);
  expect(runner.root).toBe(root);
  // Stage01 has already prepared each task.
  for (const item of manifest.items) {
    const config = join(itemTask(manifest.name, item, itemWorkDir(itemRun(runner.root, manifest.name, item.id), item.id)), "inputs", "question-config.json");
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, "{}");
  }
  const reply = (item: string, text: string) => {
    mkdirSync(join(manifest.dir, "inbox"), { recursive: true });
    writeFileSync(join(manifest.dir, "inbox", `${Date.now()}.json`), JSON.stringify({ item, text }));
  };
  return { runner, opened, manifest, reply, item: (id: string) => runner.state.items[id]! };
}

/** Make the runner's next write of its state fail, once. */
function failNextSave(runner: BatchRunner): void {
  const target = runner as unknown as { save?: () => void };
  target.save = () => {
    delete target.save;
    throw new Error("disk full");
  };
}

describe("batch runner: errors stop one item, not the process", () => {
  it("an error while handling a turn's end leaves the item to a person, and a reply takes it on", async () => {
    const t = setup();
    await t.runner.fill();
    await settle();
    failNextSave(t.runner);
    t.opened[0]!.end(FAILED);
    await settle();
    expect(unhandled).toEqual([]);
    expect(t.item("a")).toMatchObject({ status: "needs-user", inTurn: false, note: expect.stringContaining("disk full") });
    t.reply("a", "there is room again");
    await t.runner.inbox();
    await settle();
    expect(t.opened[0]!.sent.at(-1)).toBe("there is room again");
    expect(t.item("a").status).toBe("running");
  });

  it("an error in the retry timer does too", async () => {
    const t = setup();
    await t.runner.fill();
    await settle();
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    t.opened[0]!.end(FAILED);
    await rs.advanceTimersByTimeAsync(1000);
    failNextSave(t.runner);
    await rs.advanceTimersByTimeAsync(60_000);
    rs.useRealTimers();
    await settle();
    expect(unhandled).toEqual([]);
    expect(t.item("a")).toMatchObject({ status: "needs-user", note: expect.stringContaining("disk full") });
  });

  it("a session that died is resumed for the retry", async () => {
    const t = setup();
    await t.runner.fill();
    await settle();
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    t.opened[0]!.end(FAILED, "failed");
    await rs.advanceTimersByTimeAsync(60_000);
    rs.useRealTimers();
    await settle();
    expect(t.opened).toHaveLength(2);
    expect(t.opened[1]).toMatchObject({ id: "thread-1", resumed: true, state: "running" });
    expect(t.item("a").status).toBe("running");
  });
});

describe("batch runner: places", () => {
  it("a failed item frees its place, and so does a stalled one; then the batch ends", async () => {
    const ended: [string, string, string | undefined][] = [];
    const t = setup({ policy: { maxRetries: 0, maxNudges: 1 }, hooks: { attemptEnded: (id, status, error) => void ended.push([id, status, error]) } });
    const run = t.runner.run(0.05);
    await settle();
    expect(t.opened).toHaveLength(1);
    t.opened[0]!.end(FAILED);
    await settle();
    expect(t.item("a").status).toBe("failed");
    expect(t.opened).toHaveLength(2);
    t.opened[1]!.end(COMPLETED); // nothing done: reminded once
    await settle();
    t.opened[1]!.end(COMPLETED);
    await run;
    expect(t.item("b")).toMatchObject({ status: "stalled", note: expect.stringContaining("no progress") });
    expect(t.opened.map((session) => session.state)).toEqual(["closed", "closed"]);
    expect(ended).toEqual([["a", "failed", "service unavailable"], ["b", "failed", expect.stringContaining("no progress")]]);
    expect(existsSync(join(t.manifest.dir, "state.json"))).toBe(true);
  });

  it("a reply takes a stalled item up again on the same session", async () => {
    const t = setup({ items: ["a"], policy: { maxNudges: 0 } });
    await t.runner.fill();
    await settle();
    t.opened[0]!.end(COMPLETED);
    await settle();
    expect(t.item("a").status).toBe("stalled");
    expect(t.runner.done()).toBe(true);
    t.reply("a", "use the second paper");
    await t.runner.inbox();
    await settle();
    expect(t.opened[1]).toMatchObject({ id: "thread-1", resumed: true, sent: ["use the second paper"] });
  });

  it("counts failures in a row: a completed turn starts the count again", async () => {
    const t = setup({ items: ["a"] });
    await t.runner.fill();
    await settle();
    t.item("a").retries = 4;
    t.opened[0]!.end(COMPLETED);
    await settle();
    expect(t.item("a")).toMatchObject({ status: "running", retries: 0 });
  });

  it("cancelling an item ends its session at once, in the middle of a turn, and the next item starts", async () => {
    const t = setup();
    await t.runner.fill();
    await settle();
    expect(t.opened[0]!.state).toBe("running");
    const cancelled = await Promise.race([t.runner.cancelItem("a"), settle().then(() => "still waiting")]);
    expect(cancelled).toBe(true);
    expect(t.opened[0]!.closed).toEqual({ force: true });
    await t.runner.fill();
    expect(t.item("a").status).toBe("failed");
    expect(t.opened).toHaveLength(2);
  });

  it("never opens an item twice when two events ask for the next one together", async () => {
    const t = setup({ items: ["a", "b", "c"], concurrency: 2 });
    await Promise.all([t.runner.fill(), t.runner.fill()]);
    expect(t.opened).toHaveLength(2);
    expect(new Set(t.opened.map((session) => session.cwd)).size).toBe(2);
  });

  it("loads the tools without a watcher of its own", async () => {
    const t = setup({ items: ["a"] });
    const configs: unknown[] = [];
    t.runner.host.plugin = async (_plugin, config) => void configs.push(config);
    await t.runner.init();
    expect(configs).toEqual([{ watch: false }]);
    expect(JSON.parse(readFileSync(join(t.manifest.dir, "state.json"), "utf8")).name).toBe("b");
  });
});

/** The jobs directory of the runner's configuration, so a test can put a job or a notice there. */
const stateOf = (t: ReturnType<typeof setup>) => t.runner.config;

describe("batch runner: items that wait for jobs", () => {
  const waiting = async (policy?: BatchManifest["policy"]) => {
    const t = setup({ items: ["a"], ...(policy !== undefined && { policy }) });
    await t.runner.fill();
    await settle();
    saveJob(stateOf(t), { runId: "j1", ref: { run_id: "j1" }, kind: "compute", task: t.item("a").task!, projectRoot: "/p", name: "fit", submittedAt: "2026-12-01T00:00:00Z", summary: {} });
    t.opened[0]!.end(COMPLETED);
    await settle();
    expect(t.item("a").status).toBe("waiting-jobs");
    return t;
  };
  const done = (t: ReturnType<typeof setup>) => saveJob(stateOf(t), { ...loadJob(stateOf(t), "j1")!, handled: true });

  it("reminds one that has no job and no notice left to wait for", async () => {
    const t = await waiting();
    await t.runner.wake();
    await t.runner.wake();
    expect(t.opened[0]!.sent).toHaveLength(1); // the job is still open
    done(t);
    const notice = addNotice(stateOf(t), t.item("a").sessionId, t.item("a").task!, "ended")!;
    await t.runner.wake();
    await t.runner.wake();
    expect(t.opened[0]!.sent).toHaveLength(1); // its notice is on the way
    markDelivered(stateOf(t), notice);
    await t.runner.wake();
    expect(t.opened[0]!.sent).toHaveLength(1); // the notice's turn may be about to start
    await t.runner.wake();
    await settle();
    expect(t.opened[0]!.sent).toHaveLength(2);
    expect(t.item("a")).toMatchObject({ status: "running", nudges: 1 });
  });

  it("gives up on one that reminders do not move", async () => {
    const t = await waiting({ maxNudges: 0 });
    done(t);
    await t.runner.wake();
    await t.runner.wake();
    await settle();
    expect(t.item("a").status).toBe("stalled");
  });
});

describe("batch runner: replies, stops and the loop", () => {
  it("refuses a reply to a delivered item, and never blocks the others with it", async () => {
    const t = setup({ items: ["a"], policy: { maxNudges: 0 } });
    await t.runner.fill();
    await settle();
    t.item("a").status = "done";
    t.runner["sessions"].clear();
    t.reply("a", "one more thing");
    await t.runner.inbox();
    expect(readdirSync(join(t.manifest.dir, "inbox"))).toEqual([]);
    expect(readFileSync(join(t.manifest.dir, "events.jsonl"), "utf8")).toContain("reply-refused");
  });

  it("logs a reopening that failed, and sets the reply aside after a few tries", async () => {
    const t = setup({ items: ["a"], policy: { maxNudges: 0 } });
    await t.runner.fill();
    await settle();
    t.opened[0]!.end(COMPLETED);
    await settle();
    t.runner.host.start = async () => {
      throw new Error("no such account");
    };
    t.reply("a", "go on");
    for (let i = 0; i < 5; i++) await t.runner.inbox();
    const log = readFileSync(join(t.manifest.dir, "events.jsonl"), "utf8");
    expect(log.match(/no such account/g)!.length).toBeGreaterThanOrEqual(3);
    expect(t.item("a")).toMatchObject({ status: "failed", note: expect.stringContaining("no such account") });
    const [kept] = readdirSync(join(t.manifest.dir, "inbox"));
    expect(kept).toMatch(/\.failed$/);
  });

  it("stops at once, waits for its loop, and starts nothing after", async () => {
    const t = setup();
    let ended = false;
    const run = t.runner.run(60).then(() => (ended = true));
    await settle();
    await t.runner.stop();
    expect(ended).toBe(true);
    await run;
    const opened = t.opened.length;
    await settle();
    expect(t.opened).toHaveLength(opened);
  });

  it("tells a spent quota by the engine's code, whatever its words", async () => {
    const t = setup({ items: ["a"] });
    await t.runner.fill();
    await settle();
    t.opened[0]!.end({ status: "failed", error: "request refused", errorCode: "usageLimitExceeded" });
    await settle();
    expect(t.item("a")).toMatchObject({ status: "needs-user", note: expect.stringContaining("out of quota") });
  });

  it("puts a stop on a cancelled item's task, and takes it off when a person takes the item up again", async () => {
    const t = setup({ items: ["a"] });
    await t.runner.fill();
    await settle();
    const task = t.item("a").task!;
    await t.runner.cancelItem("a");
    expect(stopOf(task)).toMatchObject({ reason: "cancelled by its owner" });
    t.reply("a", "go on after all");
    await t.runner.inbox();
    await settle();
    expect(stopOf(task)).toBeUndefined();
    expect(t.item("a").status).toBe("running");
  });

  it("starts a new conversation when the engine has lost the old one, and keeps the old one on any other refusal", async () => {
    for (const [message, fresh] of [["fake: no conversation thread-1", true], ["the service is overloaded", false]] as const) {
      const t = setup({ items: ["a"], policy: { maxNudges: 0 } });
      await t.runner.fill();
      await settle();
      const record = t.item("a").record;
      t.opened[0]!.end(COMPLETED);
      await settle();
      expect(t.item("a").status).toBe("stalled");
      t.runner.host.harness("fake").resume = async () => {
        throw new Error(message);
      };
      t.reply("a", "go on");
      await t.runner.inbox();
      await settle();
      expect(t.opened).toHaveLength(fresh ? 2 : 1);
      expect(t.item("a")).toMatchObject({ status: fresh ? "running" : "failed", sessionId: fresh ? "thread-2" : "thread-1" });
      if (!fresh) continue;
      expect(t.opened[1]!.sent[0]).toContain("由你接手");
      expect(t.item("a").record).not.toBe(record);
    }
  });
});
