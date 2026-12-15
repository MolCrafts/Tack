/**
 * Taskforge batches in tack web (docs/specs/normalization.md, phase 3): each
 * item is bound to a session, each attempt is a `taskforge` job there, the
 * host remembers batches across restarts, and the API serves them.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskforgeHost, taskforgeRequest } from "../../packages/taskforge/src/dsh.ts";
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
    await host.stopAll();
    expect(existsSync(t.deps.registry)).toBe(true);
  });
});
