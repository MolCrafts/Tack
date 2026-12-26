/**
 * Session binding (docs/specs/normalization.md, phase 2): the `tackTasks`
 * projection folds DSH's job events into the Tack tasks a session owns, and
 * the autodev board survives a restart.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEvent, definition, view } from "../../packages/ui/src/index.ts";
import { RunBoard, type WorkflowEvents } from "../../packages/autodev/src/runs.ts";
import { fileBoardStore } from "../../packages/autodev/src/persist.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const registered = (jobId: string, kind: string, label = jobId) => ({ type: "job/registered", data: { jobId, owner: "agent", kind, label, startedAt: 1 } });
const settled = (jobId: string, kind: string, status: string) => ({ type: "job/settled", data: { jobId, owner: "agent", kind, label: jobId, startedAt: 1, status } });

describe("tackTasks projection", () => {
  it("lists the session's Tack tasks by kind and ignores everything else", () => {
    let state = definition.init();
    const before = state;
    state = applyEvent(state, { type: "message/user", data: {} });
    state = applyEvent(state, registered("shell-1", "shell"));
    expect(state).toBe(before);
    state = applyEvent(state, registered("c-1", "compute", "gpu-smoke"));
    state = applyEvent(state, registered("a-1", "autodev"));
    expect(applyEvent(state, registered("c-1", "compute"))).toBe(state);
    state = applyEvent(state, settled("c-1", "compute", "completed"));
    const shown = view(state);
    expect(shown.kinds).toEqual(["compute", "autodev"]);
    expect(shown.running).toBe(1);
    expect(shown.tasks[0]).toMatchObject({ jobId: "c-1", label: "gpu-smoke", status: "completed" });
    expect(applyEvent(state, settled("c-1", "compute", "completed"))).toBe(state);
    expect(definition.wire.viewSchema.parse(shown)).toEqual(shown);
  });
});

class Engine implements WorkflowEvents {
  listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  on(event: string, listener: (...args: never[]) => void): () => void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener as (...args: unknown[]) => void]);
    return () => {};
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
}

describe("autodev board persistence", () => {
  it("keeps a board it cannot read beside the new one", () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-board-"));
    dirs.push(dir);
    const path = join(dir, "board.json");
    writeFileSync(path, '{"runs": [');
    const said: string[] = [];
    const store = fileBoardStore(path, (message) => void said.push(message));
    expect(store.load()).toEqual([]);
    store.save([]);
    expect(readFileSync(`${path}.bad`, "utf8")).toBe('{"runs": [');
    expect(said).toHaveLength(1);
  });

  it("keeps runs across a restart and marks a run cut off by it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-board-"));
    dirs.push(dir);
    const store = fileBoardStore(join(dir, "board.json"));
    const engine = new Engine();
    const board = new RunBoard(undefined, undefined, store);
    board.listen(engine);
    const info = (id: string) => ({ id, meta: { name: "autodev", description: "d" } });
    engine.emit("workflow/start", info("w-1"));
    board.adopt("w-1", { provider: "codex", sessionId: "s-1", cwd: "/x" }, { cancel: () => {} });
    engine.emit("workflow/phase", info("w-1"), "Bootstrap");
    engine.emit("workflow/start", info("w-2"));
    engine.emit("workflow/end", info("w-2"), { stopReason: "completed", agentsStarted: 0 });
    board.flush();

    const after = new RunBoard(undefined, undefined, store);
    const done = after.get("w-2")!;
    expect(done.status).toBe("completed");
    const cut = after.get("w-1")!;
    expect(cut.status).toBe("error");
    expect(cut.error).toContain("interrupted");
    expect(cut.saved?.sessionId).toBe("s-1");
    expect(cut.lines.map((line) => line.text)).toContain("Bootstrap");
    expect(after.canCancel("w-1")).toBe(false);
  });
});

import { recorders, SessionBinder, type JobHandle } from "../../packages/superagent/src/sessions.ts";
import type { Task } from "../../packages/superagent/src/core/model.ts";

describe("superagent tasks belong to sessions", () => {
  it("opens a session on the first attempt, reuses it, and carries each attempt as a job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-sa-"));
    dirs.push(dir);
    const started: { spec: { kind: string; label: string; owner: string }; output: string[]; done?: Promise<unknown>; cancel?: () => void }[] = [];
    const jobs = {
      start(spec: { kind: string; label: string; owner: string; run(handle: JobHandle): { cancel(): void; done: Promise<unknown> } }) {
        const entry: (typeof started)[number] = { spec, output: [] };
        const ran = spec.run({ append: (text) => void entry.output.push(text), updateProgress: () => {} });
        entry.done = ran.done;
        entry.cancel = ran.cancel;
        started.push(entry);
        return `job-${started.length}`;
      },
    };
    const opened: string[] = [];
    const cancelled: string[] = [];
    const binder = new SessionBinder({
      path: join(dir, "sessions.json"),
      jobs: () => jobs,
      exists: async (id) => opened.includes(id),
      open: async (task) => {
        opened.push(`session-${opened.length + 1}`);
        return `session-${opened.length}`;
      },
      cancel: (key) => void cancelled.push(key),
      warn: () => {},
    });
    const task = { key: "o/r#7", repo: "o/r", number: 7, title: "fix it" } as Task;
    const log = binder.begin(task, { n: 1, driver: "codex", startedAt: 0, turns: 0 } as never);
    log.step("checkout", "running");
    await new Promise((resolve) => setTimeout(resolve, 10));
    log.log("worker says hi");
    expect(started[0]!.spec).toMatchObject({ kind: "superagent", owner: "session-1", label: "o/r#7 attempt 1 (codex)" });
    expect(started[0]!.output.join("")).toContain("[checkout] running");
    expect(started[0]!.output.join("")).toContain("worker says hi");
    started[0]!.cancel!();
    expect(cancelled).toEqual(["o/r#7"]);
    log.end("ready", "pushed");
    await expect(started[0]!.done).resolves.toMatchObject({ status: "completed", result: "pushed" });

    const second = binder.begin(task, { n: 2, driver: "codex", startedAt: 0, turns: 0 } as never);
    second.end("failed", undefined, "boom");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(opened).toEqual(["session-1"]);
    expect(binder.sessionOf("o/r#7")).toBe("session-1");
    // An attempt that ended before its session was ready still settles.
    await expect(started[1]!.done).resolves.toMatchObject({ status: "failed", detail: "boom" });
  });

  it("combines recorders", () => {
    const seen: string[] = [];
    const one = { begin: () => ({ step: () => void seen.push("a-step"), log: () => {}, end: () => void seen.push("a-end") }) };
    const two = { begin: () => ({ step: () => void seen.push("b-step"), log: () => {}, end: () => void seen.push("b-end") }) };
    const both = recorders(one, undefined, two)!;
    const log = both.begin({} as Task, {} as never)!;
    log.step("x", "running");
    log.end("ready");
    expect(seen).toEqual(["a-step", "b-step", "a-end", "b-end"]);
    expect(recorders(undefined, one)).toBe(one);
  });
});
