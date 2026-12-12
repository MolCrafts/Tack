/**
 * Session binding (docs/specs/normalization.md, phase 2): the `tackTasks`
 * projection folds DSH's job events into the Tack tasks a session owns, and
 * the autodev board survives a restart.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { mkdtempSync, rmSync } from "node:fs";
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
  it("keeps runs across a restart and marks a run cut off by it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-board-"));
    dirs.push(dir);
    const store = fileBoardStore(join(dir, "board.json"));
    const engine = new Engine();
    const board = new RunBoard(undefined, undefined, store);
    board.listen(engine);
    const info = (id: string) => ({ id, meta: { name: "autodev", description: "d" } });
    engine.emit("workflow/start", info("w-1"));
    board.adopt("w-1", { path: "p", origin: "bundled", provider: "codex", sessionId: "s-1", cwd: "/x" }, () => {});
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
