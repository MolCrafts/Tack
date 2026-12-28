/**
 * Taskforge batches in tack web (docs/specs/normalization.md, phase 3): each
 * item is bound to a session, each attempt is a `taskforge` job there, the
 * host remembers batches across restarts, and the API serves them.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskforgeHost, taskforgeRequest } from "../../packages/taskforge/src/dsh.ts";
import { parseConfig } from "../../packages/taskforge/src/shared/config.ts";
import { addNotice, pendingNotices } from "../../packages/taskforge/src/shared/jobs.ts";
import { stopOf } from "../../packages/taskforge/src/shared/stop.ts";
import type { BatchHooks, BatchManifest, BatchRunner, BatchState } from "../../packages/taskforge/src/batch/runner.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Started {
  spec: { kind: string; label: string; owner: string };
  output: string[];
  done: Promise<{ status: string; detail?: string; result?: string }>;
  cancel: () => void;
}

/** What the real runner keeps in `<batch dir>/state.json`. */
const saved = new Map<string, BatchState>();

/** A runner that plays one item's life through the hooks, step by step. */
function fakeRunner(manifest: BatchManifest, hooks: BatchHooks) {
  const state: BatchState = saved.get(manifest.dir) ?? { name: manifest.name, updatedAt: "now", items: Object.fromEntries(manifest.items.map((item) => [item.id, { id: item.id, delivery: "/d", status: "pending", turns: 0, nudges: 0, retries: 0, inTurn: false }])) } as BatchState;
  saved.set(manifest.dir, state);
  let release!: () => void;
  const finished = new Promise<void>((resolve) => (release = resolve));
  const runner = {
    root: manifest.dir,
    /** The messages of the sessions this batch has open: its first item's. */
    notified: [] as string[],
    host: {
      sessions: () => new Map([[`${manifest.name}-thread`, { status: () => "idle", on: () => () => {}, send: async (text: string) => runner.notified.push(text) }]]),
    },
    state,
    cancelled: [] as string[],
    async run() {
      for (const item of manifest.items) {
        const itemState = state.items[item.id]!;
        itemState.task = join(manifest.dir, "work", item.id);
        const session = await hooks.session!(item, itemState);
        if (session !== undefined) itemState.dshSessionId = session;
        itemState.status = "running";
        hooks.attemptStarted!(item.id, itemState);
        hooks.event!(item.id, { at: "2026-12-12T10:00:00Z", type: "started", session: "codex-thread-1" });
      }
      await finished;
    },
    async stop() {
      release();
    },
    async cancelItem(id: string) {
      runner.cancelled.push(id);
      state.items[id]!.status = "failed";
      hooks.attemptEnded!(id, "interrupted", "cancelled by its owner");
      return true;
    },
    finish(id: string) {
      state.items[id]!.status = "done";
      state.items[id]!.signal = "published";
      hooks.attemptEnded!(id, "succeeded");
    },
  };
  return runner;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tack-tf-web-"));
  dirs.push(dir);
  const started: Started[] = [];
  const opened: { workspace: string; title: string }[] = [];
  const runners: ReturnType<typeof fakeRunner>[] = [];
  const deps = {
    registry: join(dir, "home", "taskforge", "batches.json"),
    jobs: () => ({
      start(spec: Started["spec"] & { run(handle: { append(text: string): void; updateProgress(text: string): void }): { cancel(): void; done: Started["done"] } }) {
        const output: string[] = [];
        const ran = spec.run({ append: (text) => void output.push(text), updateProgress: () => {} });
        started.push({ spec, output, done: ran.done, cancel: ran.cancel });
        return `job-${started.length}`;
      },
    }),
    exists: async (id: string) => opened.some((_, index) => `session-${index + 1}` === id),
    open: async (workspace: string, title: string) => {
      opened.push({ workspace, title });
      return `session-${opened.length}`;
    },
    logger: { warn: () => {}, info: () => {} },
    runner: (manifest: BatchManifest, hooks: BatchHooks) => {
      const runner = fakeRunner(manifest, hooks);
      runners.push(runner);
      return runner as unknown as BatchRunner;
    },
  };
  const manifest: BatchManifest = { name: "b1", dir: join(dir, "batch"), controller: { harness: "codex" }, items: [{ id: "q1", request: {} }, { id: "q2", request: {} }] };
  return { dir, deps, started, opened, runners, manifest };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("taskforge batches in tack web", () => {
  it("binds each item to its own session and carries each attempt there as a taskforge job", async () => {
    const t = setup();
    const host = new TaskforgeHost(t.deps);
    await host.run(t.manifest);
    await tick();
    expect(t.opened.map((o) => o.title)).toEqual(["Taskforge: b1/q1", "Taskforge: b1/q2"]);
    expect(t.started.map((s) => s.spec)).toMatchObject([
      { kind: "taskforge", label: "b1/q1", owner: "session-1" },
      { kind: "taskforge", label: "b1/q2", owner: "session-2" },
    ]);
    expect(t.started[0]!.output.join("")).toContain("started session=codex-thread-1");
    expect(host.forSession("session-2").map((entry) => entry.item.id)).toEqual(["q2"]);
    expect(host.sessionOfTask(join(t.manifest.dir, "work", "q1", "artifacts"))).toBe("session-1");

    t.runners[0]!.finish("q1");
    await expect(t.started[0]!.done).resolves.toMatchObject({ status: "completed", result: expect.stringContaining("published") });
    t.started[1]!.cancel();
    await expect(t.started[1]!.done).resolves.toMatchObject({ status: "killed" });
    expect(t.runners[0]!.cancelled).toEqual(["q2"]);
    await host.stopAll();
  });

  it("with resumeOnStart, remembers running batches, resumes them in the same sessions, and takes replies", async () => {
    const t = setup();
    const first = new TaskforgeHost(t.deps);
    await first.run(t.manifest);
    await tick();
    await first.stopAll();
    await tick();
    const second = new TaskforgeHost(t.deps);
    await second.start(true);
    await tick();
    // No new session: the items' sessions still exist.
    expect(t.opened).toHaveLength(2);
    expect(t.runners).toHaveLength(2);
    second.reply(t.manifest.dir, "q1", "use option B", "d-1");
    expect(readdirSync(join(t.manifest.dir, "inbox"))).toHaveLength(1);
    expect(() => second.reply(t.manifest.dir, "nope", "x")).toThrow(/no item/);
    expect(await second.stop(t.manifest.dir)).toBe(true);
    expect(second.list()[0]).toMatchObject({ name: "b1", running: false });
  });

  it("without resumeOnStart, leaves a batch that was running stopped until it is run again", async () => {
    const t = setup();
    const first = new TaskforgeHost(t.deps);
    await first.run(t.manifest);
    await tick();
    await first.stopAll();
    const second = new TaskforgeHost(t.deps);
    await second.start(false);
    await tick();
    expect(t.runners).toHaveLength(1);
    expect(second.list()[0]).toMatchObject({ name: "b1", running: false });
    // Nor on the start after that: it is no longer remembered as running.
    await new TaskforgeHost(t.deps).start(true);
    await tick();
    expect(t.runners).toHaveLength(1);
    await second.run(t.manifest);
    await tick();
    expect(t.runners).toHaveLength(2);
    await second.stopAll();
  });

  it("serves the batches and the items of a session", async () => {
    const t = setup();
    const host = new TaskforgeHost(t.deps);
    await host.run(t.manifest);
    await tick();
    const get = async (query = "") => (await taskforgeRequest(host, new Request(`http://x/api/tack/taskforge${query}`))).json();
    expect(((await get()) as { batches: unknown[] }).batches).toHaveLength(1);
    expect(await get("?session=session-1")).toMatchObject({ items: [{ batch: "b1", item: { id: "q1", dshSessionId: "session-1" } }] });
    const post = (body: unknown) => taskforgeRequest(host, new Request("http://x/api/tack/taskforge", { method: "POST", body: JSON.stringify(body) }));
    expect((await post({ action: "run", manifest: t.manifest })).status).toBe(409);
    expect((await post({ action: "reply", dir: t.manifest.dir, item: "q1" })).status).toBe(400);
    expect(await (await post({ action: "cancel", dir: t.manifest.dir, item: "q2" })).json()).toEqual({ cancelled: true });
    // The shell asks this every few seconds: session ids, nothing else.
    expect(await get("?waiting=1")).toEqual({ sessions: [] });
    t.runners[0]!.state.items.q1!.status = "needs-user";
    expect(await get("?waiting=1")).toEqual({ sessions: ["session-1"] });
    await host.stopAll();
    expect(existsSync(t.deps.registry)).toBe(true);
  });

  it("follows the jobs of every batch with one watcher, which hands each notice to the batch that has its session open", async () => {
    const t = setup();
    const config = parseConfig({ stateDir: join(t.dir, "state"), watchSeconds: 1 });
    let passes = 0;
    const host = new TaskforgeHost({ ...t.deps, config: () => (passes++, config) });
    await host.start(true);
    await host.run(t.manifest);
    await host.run({ ...t.manifest, name: "b2", dir: join(t.dir, "batch2") });
    addNotice(config, "b2-thread", "/task", "job ended");
    addNotice(config, "closed-thread", "/task", "kept until it opens");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(passes).toBe(1);
    expect(t.runners.map((runner) => runner.notified)).toEqual([[], ["job ended"]]);
    await host.stopAll();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(passes).toBe(1);
  });

  it("keeps a registry it cannot read, says so, and starts a new one", async () => {
    const t = setup();
    mkdirSync(join(t.dir, "home", "taskforge"), { recursive: true });
    writeFileSync(t.deps.registry, '{"batches": [{"dir": "/dat');
    const warned: string[] = [];
    const host = new TaskforgeHost({ ...t.deps, logger: { info: () => {}, warn: (message) => void warned.push(message) } });
    expect(host.list()).toEqual([]);
    await host.run(t.manifest);
    expect(readFileSync(`${t.deps.registry}.bad`, "utf8")).toContain('"/dat');
    expect(warned.join()).toContain("batches.json.bad");
    await host.stopAll();
  });
});

describe("what a person asks of a batch", () => {
  it("refuses a reply to a delivered item, and says why", async () => {
    const t = setup();
    const host = new TaskforgeHost(t.deps);
    await host.run(t.manifest);
    await tick();
    t.runners[0]!.finish("q1");
    const post = (body: unknown) => taskforgeRequest(host, new Request("http://tack/api/tack/taskforge", { method: "POST", body: JSON.stringify(body) }));
    const refused = await post({ action: "reply", dir: t.manifest.dir, item: "q1", text: "one more thing" });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(/q1.*delivered/);
    expect((await post({ action: "reply", dir: t.manifest.dir, item: "q2", text: "go on" })).status).toBe(200);
    await host.stopAll();
  });

  it("stops the tasks of a batch that is stopped, but not of one that Tack leaves while it restarts", async () => {
    for (const forGood of [true, false]) {
      const t = setup();
      const host = new TaskforgeHost({ ...t.deps, config: () => parseConfig({ stateDir: join(t.dir, "state") }) });
      await host.run(t.manifest);
      await tick();
      const task = t.runners[0]!.state.items.q1!.task!;
      t.runners[0]!.finish("q2");
      mkdirSync(task, { recursive: true });
      writeFileSync(join(t.manifest.dir, "state.json"), JSON.stringify(t.runners[0]!.state));
      if (forGood) await host.stop(t.manifest.dir);
      else await host.stopAll();
      expect(stopOf(task) !== undefined).toBe(forGood);
      expect(stopOf(t.runners[0]!.state.items.q2!.task!)).toBeUndefined();
    }
  });

  it("keeps a notice until the session took it: a message that was refused is offered again", async () => {
    const t = setup();
    const config = parseConfig({ stateDir: join(t.dir, "state"), watchSeconds: 0.05 });
    const host = new TaskforgeHost({ ...t.deps, config: () => config });
    await host.run(t.manifest);
    await tick();
    const sent: string[] = [];
    const session = {
      status: () => "idle",
      on: () => () => {},
      send: async (text: string) => {
        sent.push(text);
        if (sent.length === 1) throw new Error("the session has just ended");
        return { status: "completed" };
      },
    };
    Object.assign(t.runners[0]!.host, { sessions: () => new Map([["b1-thread", session]]) });
    addNotice(config, "b1-thread", "/task", "job ended");
    await host.start(false);
    await expect.poll(() => pendingNotices(config).length, { timeout: 5000 }).toBe(0);
    expect(sent).toEqual(["job ended", "job ended"]);
    await host.stopAll();
  });
});
