/**
 * @tack/spur without a runtime: the run board fed by the engine's `workflow/*` events, a background
 * launch (job, durable `tool-workflow/*` session records, cancel) against a
 * stand-in engine, and the Spur panel API.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JUDICIOUS_NOTE, LOOP, RunBoard, workerPrompt } from "../../packages/spur/src/index.ts";
import { mostCalls } from "../../packages/spur/src/core/config.ts";
import { AGENT_ORDER, type AgentOrder, TEARDOWN } from "../../packages/devkit/src/index.ts";
import { SeriesEvents } from "../../packages/spur/src/core/engine.ts";
import { Followers, launch, type WorkflowResult } from "../../packages/spur/src/launch.ts";
import { labRecorder, type RunRecorder } from "../../packages/spur/src/record.ts";
import { spurRequest } from "../../packages/spur/src/web.ts";
import { needRein, parseConfig, type Workflows } from "../../packages/spur/src/host.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { resumeInterrupted, resumeRun } from "../../packages/spur/src/resume.ts";
import type { BoardStore, RunView } from "../../packages/spur/src/runs.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const META = { name: "x", description: "d", phases: [{ title: "A", detail: "x" }] };

/** A tiny event bus with the plugin context's `on` and a way to emit. */
function bus() {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  return {
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return () => undefined;
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
}

describe("a worker's prompt", () => {
  it("says what a read-only or worktree step may do, and always ends with Judicious and the skill files it names", () => {
    expect(workerPrompt({ prompt: "p1", worktree: true })).toMatch(/^p1\n\nISOLATION: /);
    // Which branch, from where and in which directory is the step's to say, once.
    expect(workerPrompt({ prompt: "p1", worktree: true }).slice(0, -JUDICIOUS_NOTE.length)).not.toMatch(/worktree add|HEAD|-b /);
    expect(workerPrompt({ prompt: "p2", readOnly: true })).toBe(`READ-ONLY: inspect only. Do not edit, create or delete files, and do not commit.\n\np2${JUDICIOUS_NOTE}`);
    expect(workerPrompt({ prompt: "p3" })).toBe(`p3${JUDICIOUS_NOTE}`);
    // Every skill file the note names is shipped.
    const files = [...JUDICIOUS_NOTE.matchAll(/^- \w+: (\/\S+SKILL\.md)$/gm)].map((m) => m[1]!);
    expect(files).not.toEqual([]);
    for (const path of files) expect(readFileSync(path, "utf8")).toMatch(/^---\nname: /);
  });
});

describe("Rein", () => {
  const host = (...names: string[]) => (service: string) => (service === "subagents" ? { list: () => names } : undefined);

  it("has to be there where work is reviewed", () => {
    expect(() => needRein(host("codex", "claude-code"))).toThrow(/mount @tack\/rein.*review false/);
    expect(() => needRein(host("codex", "rein"))).not.toThrow();
  });
});

describe("run board", () => {
  it("follows a run's phases, agents and settlement from the engine's events", () => {
    const events = bus();
    const board = new RunBoard(() => new Date("2026-11-18T00:00:00Z"));
    board.listen(events as never);
    const info = { id: "run-1", meta: { name: "loop", description: "d", phases: [{ title: "A" }] } };
    events.emit("workflow/start", info);
    events.emit("workflow/phase", info, "A");
    events.emit("workflow/agent-start", info, { seq: 1, label: "w1", phase: "A", childId: "c1" });
    events.emit("workflow/agent-start", info, { seq: 2, label: "w2", childId: "c2" });
    events.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
    events.emit("workflow/log", info, "hello");
    events.emit("workflow/end", info, { stopReason: "cancelled", agentsStarted: 2 });
    const run = board.get("run-1")!;
    expect(run.status).toBe("cancelled");
    expect(run.phase).toBe("A");
    expect(run.agents.map((agent) => agent.outcome)).toEqual(["completed", "cancelled"]);
    expect(run.lines.map((line) => line.text)).toEqual(["A", "hello"]);
    expect(board.canCancel("run-1")).toBe(false);
  });
});

describe("what the board keeps", () => {
  const start = (events: ReturnType<typeof bus>, id: string) => events.emit("workflow/start", { id, meta: META });

  it("drops no run of its own for scripts the model runs, and keeps the newest of each", () => {
    let kept: RunView[] = [];
    const events = bus();
    const board = new RunBoard(undefined, undefined, { load: () => [], save: (runs) => void (kept = [...runs]) });
    board.listen(events as never);
    const end = (id: string) => events.emit("workflow/end", { id, meta: META }, { stopReason: "completed", agentsStarted: 0 });
    for (let i = 0; i < 25; i += 1) {
      start(events, `own-${i}`);
      board.adopt(`own-${i}`, { provider: "codex", sessionId: "s", cwd: "/w" }, { cancel: () => undefined });
      end(`own-${i}`);
    }
    for (let i = 0; i < 60; i += 1) {
      start(events, `script-${i}`);
      end(`script-${i}`);
    }
    board.flush();
    const ids = board.list().map((run) => run.id);
    expect(ids.filter((id) => id.startsWith("own-"))).toHaveLength(20);
    expect(ids).toEqual(expect.arrayContaining(["own-24", "own-5", "script-59"]));
    expect(ids.length).toBeLessThanOrEqual(41);
    expect(kept.filter((run) => run.saved !== undefined)).toHaveLength(20);
  });

  it("says once that it cannot be saved, or that a run cannot be recorded, and goes on", () => {
    const warned: string[] = [];
    const events = bus();
    let full = true;
    const board = new RunBoard(undefined, () => { throw new Error("read-only workspace"); }, { load: () => [], save: () => { if (full) throw new Error("ENOSPC"); } }, (message) => void warned.push(message));
    board.listen(events as never);
    start(events, "a");
    board.adopt("a", { provider: "codex", sessionId: "s", cwd: "/w" }, { cancel: () => undefined });
    board.flush();
    board.flush();
    expect(warned).toEqual([expect.stringContaining("read-only workspace"), expect.stringContaining("ENOSPC")]);
    full = false;
    board.flush();
    full = true;
    board.flush();
    expect(warned).toHaveLength(3);
    expect(board.get("a")!.status).toBe("running");
  });
});

/** A stand-in engine: emits the run's events on `events`, settles when told. */
function fakeEngine(events: ReturnType<typeof bus>) {
  const started: { request: Record<string, unknown>; settle(result: WorkflowResult): void; cancelled?: string }[] = [];
  return {
    started,
    start(request: Record<string, unknown>) {
      let settle!: (result: WorkflowResult) => void;
      const result = new Promise<WorkflowResult>((done) => (settle = done));
      const meta = request.meta as { name: string; description: string };
      const id = `run-${started.length + 1}`;
      const entry = { request, settle: (value: WorkflowResult) => { events.emit("workflow/end", { id, meta }, value); settle(value); } } as (typeof started)[number];
      started.push(entry);
      queueMicrotask(() => events.emit("workflow/start", { id, meta }));
      return { id, meta, result, cancel: (reason?: string) => { entry.cancelled = reason ?? "cancelled"; entry.settle({ value: null, stopReason: "cancelled", agentsStarted: 0 }); }, dispose: async () => undefined };
    },
  };
}

function fakeJobs() {
  const jobs: { spec: Record<string, unknown>; lines: string[]; progress: string[]; outcome?: Promise<unknown>; hooks?: { cancel(reason?: string): void } }[] = [];
  return {
    jobs,
    start(spec: { run(job: unknown): { cancel(reason?: string): void; done: Promise<unknown> } } & Record<string, unknown>) {
      const entry: (typeof jobs)[number] = { spec, lines: [], progress: [] };
      const hooks = spec.run({ id: `workflow-${jobs.length + 1}`, append: (text: string) => entry.lines.push(text), updateProgress: (line: string) => entry.progress.push(line) });
      entry.outcome = hooks.done;
      entry.hooks = hooks;
      jobs.push(entry);
      return `workflow-${jobs.length}`;
    },
  };
}

function setup(recorder?: RunRecorder, store?: BoardStore) {
  const events = bus();
  const engine = fakeEngine(events);
  const jobs = fakeJobs();
  const warnings: string[] = [];
  const board = new RunBoard(undefined, recorder, store, (message) => void warnings.push(message));
  board.listen(events as never);
  const logger = { warn: (message: string) => void warnings.push(message) };
  const followers = new Followers(events as never, logger);
  const records: { type: string; data: unknown }[] = [];
  const parent = { id: "session-1", session: { id: "session-1", append: (type: string, data: unknown) => void records.push({ type, data }) } };
  const deps = { engine: engine as never, jobs: () => jobs as never, board, logger, maxResultChars: 1000 };
  return { events, engine, jobs, board, followers, records, parent, deps, warnings };
}

describe("launching a run", () => {
  it("runs it as an owned job, writes DSH's workflow records to the session, and settles the job with the value", async () => {
    const t = setup();
    const launched = launch(t.deps, t.followers, { meta: META, args: { a: 1 }, provider: "codex", parent: t.parent as never, cwd: "/w", toolCall: { callId: "call-1" } });
    expect(launched.jobId).toBe("workflow-1");
    const request = t.engine.started[0]!.request;
    expect(request.subagentProvider).toBe("codex");
    expect(request.args).toEqual({ a: 1 });
    expect(t.jobs.jobs[0]!.spec).toMatchObject({ kind: "spur", label: "x", owner: "session-1", toolCall: { callId: "call-1" } });
    await Promise.resolve();
    const info = { id: launched.runId, meta: META };
    t.events.emit("workflow/phase", info, "A");
    t.events.emit("workflow/agent-start", info, { seq: 1, label: "w", phase: "A", childId: "child-1" });
    t.events.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
    t.engine.started[0]!.settle({ value: { ok: true }, stopReason: "completed", agentsStarted: 1 });
    expect(await t.jobs.jobs[0]!.outcome).toEqual({ status: "completed", detail: "1 agent", result: 'workflow "x" completed (1 agent).\nReturn value:\n{\n  "ok": true\n}' });
    expect(t.records.map((record) => record.type)).toEqual(["tool-workflow/run-start", "tool-workflow/agent-start", "tool-workflow/agent-end", "tool-workflow/run-end"]);
    expect(t.records[1]!.data).toEqual({ runId: launched.runId, seq: 1, label: "w", phase: "A", childId: "child-1" });
    expect(t.jobs.jobs[0]!.progress).toEqual(["A"]);
    const run = t.board.get(launched.runId)!;
    expect(run).toMatchObject({ status: "completed", value: { ok: true }, saved: { provider: "codex", sessionId: "session-1", jobId: "workflow-1" } });
  });

  it("cancels from the board and settles the job killed", async () => {
    const t = setup();
    const launched = launch(t.deps, t.followers, { meta: META, provider: "codex", parent: t.parent as never, cwd: "/w" });
    await Promise.resolve();
    expect(t.board.canCancel(launched.runId)).toBe(true);
    expect(t.board.cancel(launched.runId)).toBe(true);
    expect(t.engine.started[0]!.cancelled).toBe("cancelled by its owner (Spur panel or tack spur cancel)");
    expect(await t.jobs.jobs[0]!.outcome).toEqual({ status: "killed" });
    expect((await launched.result).stopReason).toBe("cancelled");
    expect(t.board.get(launched.runId)!.status).toBe("cancelled");
  });

  it("runs in the foreground when asked, and the caller's abort cancels it", async () => {
    const t = setup();
    const abort = new AbortController();
    const launched = launch(t.deps, t.followers, { meta: META, provider: "spawn", parent: t.parent as never, cwd: "/w", background: false, signal: abort.signal });
    expect(launched.jobId).toBeUndefined();
    expect(t.jobs.jobs).toHaveLength(0);
    abort.abort();
    expect((await launched.result).stopReason).toBe("cancelled");
    expect(t.engine.started[0]!.cancelled).toBe("parent step aborted");
  });

  it("keeps running when the session refuses a record, and warns once", async () => {
    const t = setup();
    const parent = { id: "s", session: { id: "s", append: () => { throw new Error("closed"); } } };
    const launched = launch(t.deps, t.followers, { meta: META, provider: "codex", parent: parent as never, cwd: "/w" });
    t.engine.started[0]!.settle({ value: 1, stopReason: "completed", agentsStarted: 0 });
    expect((await launched.result).stopReason).toBe("completed");
    expect(t.warnings).toHaveLength(1);
  });
});

describe("Spur panel API", () => {
  function api(overrides: Partial<Workflows> = {}, get: (name: string) => unknown = () => undefined) {
    const board = new RunBoard();
    const workflows = { board, run: () => { throw new Error("not here"); }, ...overrides } as Workflows;
    return (request: Request) => spurRequest({ workflows, config: { provider: "codex", maxResultChars: 1000, persist: false, resumeOnStart: false }, get }, request);
  }

  it("describes the loop and lists only the runs it started", async () => {
    const handler = api();
    const listed = await (await handler(new Request("http://h/api/tack/spur"))).json() as { spur: { name: string; phases: string[] }; provider: string; runs: unknown[] };
    expect(listed.spur.name).toBe("spur");
    expect(listed.spur.phases[0]).toBe("Bootstrap");
    expect(listed).toMatchObject({ provider: "codex", runs: [] });
    expect((await handler(new Request("http://h/api/tack/spur?run=nope"))).status).toBe(404);
  });

  it("refuses a run without a session or outside the web composition, and a cancel it cannot perform", async () => {
    const handler = api();
    const post = (body: unknown) => handler(new Request("http://h/api/tack/spur", { method: "POST", body: JSON.stringify(body) }));
    expect((await post({ action: "run" })).status).toBe(400);
    expect((await post({ action: "run", session: "s" })).status).toBe(503);
    expect((await post({ action: "run", session: "s", args: [1] })).status).toBe(400);
    expect((await post({ action: "cancel", run: "nope" })).status).toBe(409);
    expect((await post({ action: "end", run: "nope" })).status).toBe(409);
    expect((await post({ action: "explode" })).status).toBe(400);
    expect((await post({ action: "run", session: "s", workspace: "/w" })).status).toBe(400);
    expect((await post({ action: "run", workspace: "relative" })).status).toBe(503);
  });

  it("opens a titled session in the workspace for a run started without one", async () => {
    const root = mkdtempSync(join(tmpdir(), "workflows-open-"));
    const created: unknown[] = [], renamed: unknown[] = [], registered: string[] = [];
    let parent: unknown;
    const agent = { session: { id: "new", header: { cwd: root } } };
    const services: Record<string, unknown> = {
      sessionController: {
        resolveAgent: async () => ({ agent }),
        create: async (request: { sessionId: string }) => { created.push(request); return { sessionId: request.sessionId }; },
        rename: async (request: unknown) => { renamed.push(request); },
      },
      workspaceRegistry: { list: () => [], create: async (path: string) => { registered.push(path); return { id: "ws-1", path }; } },
      agentPresets: { resolve: async () => ({ id: "default" }) },
    };
    const handler = api({
      run: (request) => {
        parent = request.parent;
        return { runId: "run-1", jobId: "job-1", provider: "codex", result: Promise.resolve({ stopReason: "completed", agentsStarted: 0 }), name: "spur" } as never;
      },
    }, (name) => services[name]);
    const response = await handler(new Request("http://h/api/tack/spur", { method: "POST", body: JSON.stringify({ action: "run", workspace: root }) }));
    const body = await response.json() as { sessionId: string; runId: string };
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ runId: "run-1", jobId: "job-1" });
    expect(body.sessionId).toMatch(/^session-/);
    expect(registered).toEqual([realpathSync(root)]);
    expect(created).toEqual([{ sessionId: body.sessionId, workspaceId: "ws-1", agentPreset: "default" }]);
    expect(renamed).toEqual([{ sessionId: body.sessionId, title: "Spur" }]);
    expect(parent).toBe(agent);
    const missing = await handler(new Request("http://h/api/tack/spur", { method: "POST", body: JSON.stringify({ action: "run", workspace: join(root, "gone") }) }));
    expect(missing.status).toBe(404);
  });
});

describe("recording runs in the session's workspace", () => {
  it("writes a run started here as an execution: phases and agents in the journal, log lines, the value, the final status", async () => {
    const root = mkdtempSync(join(tmpdir(), "workflows-ws-"));
    const cwd = join(root, "sub");
    mkdirSync(cwd);
    const t = setup(labRecorder(() => [root]));
    const launched = launch(t.deps, t.followers, { meta: META, provider: "codex", parent: t.parent as never, cwd });
    await Promise.resolve();
    const info = { id: launched.runId, meta: META };
    t.events.emit("workflow/phase", info, "A");
    t.events.emit("workflow/agent-start", info, { seq: 1, label: "w", phase: "A", childId: "child-1" });
    t.events.emit("workflow/log", info, "hello");
    t.events.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
    t.engine.started[0]!.settle({ value: { ok: true }, stopReason: "completed", agentsStarted: 1 });
    await t.jobs.jobs[0]!.outcome;
    const runs = join(root, "projects", "spur", "experiments", "x", "runs");
    const [run] = readdirSync(runs);
    const execution = join(runs, run!, "executions", "e01");
    expect(JSON.parse(readFileSync(join(execution, "execution.json"), "utf8"))).toMatchObject({ status: "succeeded", executor: { plugin: "@tack/spur", dsh_session_id: "session-1", workflow_run: launched.runId, provider: "codex" } });
    const journal = JSON.parse(readFileSync(join(execution, "workflow.json"), "utf8")) as { task_configs: { task_id: string; status: string }[] };
    expect(journal.task_configs.map((task) => [task.task_id, task.status])).toEqual([["A", "completed"], ["agent-1", "completed"]]);
    expect(readFileSync(join(execution, "run.log"), "utf8")).toBe("hello\n");
    expect(JSON.parse(readFileSync(join(execution, "out", "result.json"), "utf8"))).toEqual({ ok: true });
  });

  it("leaves a project's own index.md alone, says once why the run has no record, and carries the run on", async () => {
    const root = mkdtempSync(join(tmpdir(), "own-index-"));
    dirs.push(root);
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "index.md"), "# My project\n");
    const t = setup(labRecorder(() => [root]));
    const launched = launch(t.deps, t.followers, { meta: META, provider: "codex", parent: t.parent as never, cwd: root });
    await Promise.resolve();
    const info = { id: launched.runId, meta: META };
    t.events.emit("workflow/phase", info, "A");
    t.events.emit("workflow/log", info, "hello");
    t.engine.started[0]!.settle({ value: { ok: true }, stopReason: "completed", agentsStarted: 0 });
    await t.jobs.jobs[0]!.outcome;
    expect(t.warnings).toEqual([expect.stringMatching(new RegExp(`${launched.runId} is not recorded.*the project's own file`))]);
    expect(t.board.get(launched.runId)).toMatchObject({ status: "completed", value: { ok: true } });
    expect(readFileSync(join(root, "index.md"), "utf8")).toBe("# My project\n");
    expect(readdirSync(root).sort()).toEqual([".git", "index.md"]);
    expect(readdirSync(join(root, ".git"))).toEqual([]);
  });

  it("persists call ownership independently of script phase, sequence and completion order", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownership-"));
    dirs.push(root);
    const t = setup(labRecorder(() => [root]));
    const run = launch(t.deps, t.followers, { meta: META, provider: "codex", parent: t.parent as never, cwd: root });
    await Promise.resolve();
    const info = { id: run.runId, meta: META };
    t.events.emit("workflow/phase", info, "Census");
    for (const agent of [{ seq: 7, phase: "Verify" }, { seq: 3, phase: "Research" }, { seq: 2 }]) {
      t.events.emit("workflow/agent-start", info, { ...agent, label: "parallel", childId: String(agent.seq) });
    }
    t.events.emit("workflow/agent-end", info, { seq: 3, outcome: "completed" });
    const response = await spurRequest({ workflows: { board: t.board } as Workflows, config: { provider: "codex", maxResultChars: 1000, persist: false, resumeOnStart: false }, get: () => undefined }, new Request("http://h/api/tack/spur?run=" + run.runId));
    expect(await response.json()).toMatchObject({ run: { phase: "Census", journal: { execution: "e01", task_configs: [
      { task_id: "A" }, { task_id: "Census", status: "running" },
      { task_id: "agent-7", config: { phase: "Verify" } },
      { task_id: "agent-3", config: { phase: "Research" }, status: "completed" },
      { task_id: "agent-2", config: {} },
    ] } } });
    t.engine.started[0]!.settle({ value: null, stopReason: "completed", agentsStarted: 3 });
    await t.jobs.jobs[0]!.outcome;
  });

  it("writes each phase's progress as molab progress samples on that phase's task, once per change", async () => {
    const root = mkdtempSync(join(tmpdir(), "progress-"));
    dirs.push(root);
    const t = setup(labRecorder(() => [root]));
    const meta = { name: "x", description: "", phases: [{ title: "Census" }, { title: "Implement" }] };
    const run = launch(t.deps, t.followers, { meta, provider: "codex", parent: t.parent as never, cwd: root });
    await Promise.resolve();
    const info = { id: run.runId, meta };
    t.events.emit("workflow/phase", info, "Census");
    t.events.emit("workflow/agent-start", info, { seq: 1, label: "census-w1", phase: "Census", childId: "1" });
    t.events.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
    for (const slug of ["eri", "df"]) t.events.emit("workflow/fact", info, { fact: "item", slug, state: "queued" });
    t.events.emit("workflow/phase", info, "Implement");
    t.events.emit("workflow/agent-start", info, { seq: 2, label: "impl-eri", phase: "Implement", item: "eri", childId: "2" });
    t.events.emit("workflow/agent-end", info, { seq: 2, outcome: "completed" });
    t.events.emit("workflow/log", info, "an unrelated line");
    t.engine.started[0]!.settle({ value: null, stopReason: "completed", agentsStarted: 2 });
    await t.jobs.jobs[0]!.outcome;
    const runs = join(root, "projects", "spur", "experiments", "x", "runs");
    const records = readFileSync(join(runs, readdirSync(runs)[0]!, "executions", "e01", "metrics.mlp.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    // molab's monitor reads the latest sample per `tags.task`: `s` of `tags.progress_total`.
    expect(records.map((r) => [r.t, r.tags.task, r.s, r.tags.progress_total])).toEqual([
      ["scalar", "Census", 0, 1],
      ["scalar", "Census", 1, 1],
      ["scalar", "Implement", 0, 2],
      ["scalar", "Implement", 1, 2],
    ]);
  });

  it("records nothing for a session outside every workspace", async () => {
    const t = setup(labRecorder(() => []));
    const outside = mkdtempSync(join(tmpdir(), "workflows-outside-"));
    launch(t.deps, t.followers, { meta: META, provider: "codex", parent: t.parent as never, cwd: outside });
    await Promise.resolve();
    t.engine.started[0]!.settle({ value: 1, stopReason: "completed", agentsStarted: 0 });
    await t.jobs.jobs[0]!.outcome;
    expect(existsSync(join(outside, "projects"))).toBe(false);
  });
});

describe("resumeOnStart", () => {
  const run = (id: string, status: RunView["status"], saved?: RunView["saved"]): RunView => ({ id, name: "spur", description: "", phases: [], status, agents: [{ seq: 1, label: "w", childId: "c1", outcome: "running", startedAt: "t" }], lines: [], startedAt: "t", ...(saved !== undefined && { saved }) });
  const saved = (sessionId: string): NonNullable<RunView["saved"]> => ({ provider: "claude-code", sessionId, cwd: "/w", args: { target: sessionId } });

  it("runs each run the restart cut off again, same args and provider in the same session, and says so on the old run", async () => {
    const stored = [run("old-1", "running", saved("s1")), run("old-2", "running", saved("gone")), run("done-1", "completed", saved("s1")), run("foreign", "running")];
    let kept: RunView[] = [];
    const board = new RunBoard(undefined, undefined, { load: () => structuredClone(stored), save: (runs) => void (kept = runs) });
    const started: { args?: unknown; provider?: string; parent: unknown }[] = [];
    const workflows = { run: (request: (typeof started)[number]) => { started.push(request); return { runId: `new-${started.length}`, result: Promise.resolve() }; } };
    const agents: Record<string, unknown> = { s1: { id: "agent-s1" } };
    const logs: string[] = [];
    await resumeInterrupted({ board, workflows: workflows as never, journals: undefined, agentOf: async (id) => {
      if (agents[id] === undefined) throw new Error(`session ${id} cannot be opened`);
      return agents[id] as never;
    }, logger: { info: (m) => void logs.push(m), warn: (m) => void logs.push(`warn ${m}`) } });

    expect(started).toEqual([{ args: { target: "s1" }, resume: "old-1", provider: "claude-code", parent: { id: "agent-s1" } }]);
    board.flush();
    expect(kept.find((r) => r.id === "old-1")).toMatchObject({ status: "error", resumedAs: "new-1", error: expect.stringContaining("resumed as new-1") });
    expect(kept.find((r) => r.id === "old-2")!.error).toBe("interrupted: tack web stopped while the run was going; not carried on: session gone cannot be opened");
    expect(logs.some((m) => m.startsWith("warn") && m.includes("old-2") && m.includes("cannot be opened"))).toBe(true);
  });

  it("carries one run on from the panel once, with another number of agents, and refuses what cannot go on", async () => {
    const publishing = { ...saved("s1"), args: { pipeline: ["dev"], deliver: "pr" } };
    const stored = [run("cut", "running", saved("s1")), run("changed", "cancelled", saved("s1")), run("pr", "running", publishing), run("local", "running", { ...publishing, args: { pipeline: ["dev"], deliver: "local" } })];
    const board = new RunBoard(undefined, undefined, { load: () => structuredClone(stored), save: () => undefined });
    const started: Record<string, unknown>[] = [];
    const workflows = { board, run: (request: Record<string, unknown>) => {
      started.push(request);
      board.listen({ on: (event: string, listener: (info: unknown) => void) => { if (event === "workflow/start") listener({ id: `new-${started.length}`, meta: META }); return () => undefined; } } as never);
      return { runId: `new-${started.length}`, provider: "claude-code", result: Promise.resolve() };
    } };
    const agent = { id: "agent-s1" };
    const post = async (body: unknown) => {
      const response = await spurRequest({ workflows: workflows as never, config: { provider: "codex", maxResultChars: 1000, persist: false, resumeOnStart: false }, get: (name) => (name === "sessionController" ? { resolveAgent: async () => ({ agent }) } : undefined) }, new Request("http://h/api/tack/spur", { method: "POST", body: JSON.stringify(body) }));
      return { status: response.status, ...((await response.json()) as { error?: string; runId?: string }) };
    };
    expect(await post({ action: "resume", run: "cut", agents: 0 })).toMatchObject({ status: 400 });
    expect(await post({ action: "resume", run: "cut", agents: 40 })).toMatchObject({ status: 200, runId: "new-1" });
    expect(started[0]).toMatchObject({ args: { target: "s1", agents: 40 }, resume: "cut", parent: agent });
    expect((await post({ action: "resume", run: "cut" })).error).toContain("carried on as new-1: name that one");
    expect(await post({ action: "resume", run: "changed", args: ["x"] })).toMatchObject({ status: 400 });
    expect(await post({ action: "resume", run: "changed", args: { goal: "new" }, agents: 5 })).toMatchObject({ status: 200, runId: "new-2" });
    expect(started.pop()!).toMatchObject({ args: { goal: "new", agents: 5 }, provider: "claude-code" });
    for (const wrong of [{ gpu_budget: -1 }, { gpu_budget: "2" }, { provider: "" }]) expect(await post({ action: "resume", run: "changed", ...wrong })).toMatchObject({ status: 400 });
    expect((await post({ action: "resume", run: "new-1" })).error).toMatch(/not started by spur/);
    expect((await post({ action: "resume", run: "pr" })).error).toContain("it publishes: check its delivery first");
    // A pipeline has no journal: it starts over.
    expect(await post({ action: "resume", run: "local" })).toMatchObject({ status: 200 });
    expect(started[1]).not.toHaveProperty("resume");
    expect(started).toHaveLength(2);
  });

  it("takes another provider and another GPU budget, and says nothing about GPUs when nobody named them", async () => {
    const asked = async (change: object) => {
      const board = new RunBoard(undefined, undefined, { load: () => [run("cut", "cancelled", { ...saved("s1"), args: { target: "s1", compute: { cpus: 8, gpu_budget: 4 } } })], save: () => undefined });
      let started: Record<string, unknown> = {};
      await resumeRun(board, { run: (request: Record<string, unknown>) => ((started = request), { runId: "new", result: Promise.resolve() }) } as never, async () => ({}) as never, "cut", change);
      return started;
    };
    expect(await asked({})).not.toHaveProperty("gpus");
    expect(await asked({ gpus: 2, provider: "codex" })).toMatchObject({ gpus: 2, provider: "codex", args: { target: "s1", compute: { cpus: 8, gpu_budget: 2 } } });
    expect(await asked({ args: { goal: "g", compute: { gpu_budget: 1 } } })).toMatchObject({ gpus: 1, args: { goal: "g", compute: { gpu_budget: 1 } } });
    expect(await asked({ args: { goal: "g" } })).not.toHaveProperty("gpus");
    await expect(asked({ args: { compute: { gpu_budget: "all" } } })).rejects.toThrow("whole number");
  });

  it("goes on after Tack was stopped in order, not after someone cancelled it", async () => {
    // The words are DSH's: a new version that changes them must fail here.
    const registry = readFileSync(join(import.meta.dirname, "../../node_modules/@deepseek-ai/dsh-jobs-local/lib/index.js"), "utf8");
    for (const reason of TEARDOWN) expect(registry).toContain(`cancelForTeardown(${reason === "owner disposed" ? "owned" : "all"}, "${reason}")`);
    let kept: RunView[] = [];
    const t = setup(undefined, { load: () => [], save: (runs) => void (kept = structuredClone(runs)) });
    const ids: string[] = [];
    for (const reason of [...TEARDOWN, "cancelled by the user", undefined]) {
      ids.push(launch(t.deps, t.followers, { meta: META, provider: "codex", parent: t.parent as never, cwd: "/w" }).runId);
      await Promise.resolve();
      t.jobs.jobs.at(-1)!.hooks!.cancel(reason);
      await t.jobs.jobs.at(-1)!.outcome;
    }
    expect(ids.map((id) => t.board.get(id)!.status)).toEqual(["error", "error", "cancelled", "cancelled"]);
    expect(t.board.get(ids[0]!)!.error).toContain("interrupted: tack web stopped");
    const next = new RunBoard(undefined, undefined, { load: () => structuredClone(kept), save: (runs) => void (kept = structuredClone(runs)) });
    expect(next.interrupted.map((one) => one.id)).toEqual(ids.slice(0, 2));
    // Somebody asked for its end, and Tack stopped before it got there: it does not begin again by itself.
    const asked = launch(t.deps, t.followers, { meta: META, provider: "codex", parent: t.parent as never, cwd: "/w" }).runId;
    await Promise.resolve();
    t.board.askedToEnd(asked, "cancelled by its owner");
    const killed = new RunBoard(undefined, undefined, { load: () => structuredClone(kept), save: () => undefined });
    expect(killed.get(asked)).toMatchObject({ status: "cancelled", error: "cancelled by its owner" });
    expect(killed.interrupted.map((one) => one.id)).not.toContain(asked);
    t.jobs.jobs.at(-1)!.hooks!.cancel(TEARDOWN[0]);
    await t.jobs.jobs.at(-1)!.outcome;
    expect(t.board.get(asked)!.status).toBe("cancelled");
    // Until each was carried on or refused; then never again.
    next.resumedAs(ids[0]!, "new-1");
    next.notResumed(ids[1]!, "no session");
    next.flush();
    expect(new RunBoard(undefined, undefined, { load: () => structuredClone(kept), save: () => undefined }).interrupted).toEqual([]);
  });

  it("stops carrying a run on by itself when three starts in a row finished nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spur-fruitless-"));
    dirs.push(dir);
    const attempt = async (id: string) => {
      const board = new RunBoard(undefined, undefined, { load: () => [run(id, "running", saved("s1"))], save: () => undefined });
      const started: string[] = [];
      const warned: string[] = [];
      await resumeInterrupted({ board, journals: dir, workflows: { run: () => { started.push(id); return { runId: "new", result: Promise.resolve() }; } } as never, agentOf: async () => ({}) as never, logger: { info: () => undefined, warn: (m) => void warned.push(m) } });
      return [started.length, warned.join()];
    };
    const open = (id: string, from?: string) => Journal.open(id, { dir, ...(from !== undefined && { from }) });
    const first = open("r1");
    first.write({ e: "answer", key: "a/0/impl-a", value: 1 });
    first.close();
    for (const n of [2, 3]) open(`r${n}`, `r${n - 1}`).close();
    expect(await attempt("r3")).toEqual([1, ""]);
    open("r4", "r3").close();
    expect(await attempt("r4")).toEqual([0, expect.stringContaining("tack spur resume r4")]);
    const fifth = open("r5", "r4");
    fifth.write({ e: "answer", key: "a/0/verify-a", value: 1 });
    fifth.close();
    expect(await attempt("r5")).toEqual([1, ""]);
  });

  it("is on unless turned off, and needs the board to be kept", () => {
    expect(parseConfig({}).resumeOnStart).toBe(true);
    expect(parseConfig({ persist: false }).resumeOnStart).toBe(false);
    expect(parseConfig({ resumeOnStart: false }).resumeOnStart).toBe(false);
    expect(parseConfig({ resumeOnStart: true }).resumeOnStart).toBe(true);
    expect(() => parseConfig({ resumeOnStart: "yes" })).toThrow(/must be a boolean/);
    expect(() => parseConfig({ resumeOnStart: true, persist: false })).toThrow(/needs persist/);
  });
});


describe("Spur pipeline execution on DSH", () => {
  it("projects distinct child IDs and one-based call numbers onto one run, preserving unrelated events", async () => {
    const native = bus();
    const series = new SeriesEvents(native as never);
    const board = new RunBoard();
    board.listen(series.taps);
    let count = 0;
    const engine = series.engine({
      start(request) {
        const id = "child-script-" + ++count;
        const info = { id, meta: request.meta };
        native.emit("workflow/start", info);
        native.emit("workflow/agent-start", info, { seq: 1, childId: "worker-" + count, label: request.meta.description });
        native.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
        const value: WorkflowResult = { stopReason: "completed", value: count, agentsStarted: 1 };
        native.emit("workflow/end", info, value);
        return { ...info, result: Promise.resolve(value), cancel() {}, async dispose() {} };
      },
    }, async ({ decide }) => {
      for (const phase of ["Discovery", "Research"]) await decide({ phase, prompt: "read", schema: {} });
      return "ok";
    });
    const run = engine.start({ parent: {} as never, meta: LOOP });
    const other = { id: "unrelated", meta: { ...META, name: "other" } };
    native.emit("workflow/start", other);
    expect(await run.result).toMatchObject({ stopReason: "completed", agentsStarted: 2 });
    expect(board.get("child-script-1")).toBeUndefined();
    expect(board.get("unrelated")?.status).toBe("running");
    const recorded = board.get(String(run.id))!;
    expect(recorded.status).toBe("completed");
    expect(recorded.agents.map((a) => [a.seq, a.childId, a.outcome])).toEqual([
      [1, "worker-1", "completed"], [2, "worker-2", "completed"],
    ]);
  });
  it("has the steps that only read run without a sandbox where its row says so, and no other step", async () => {
    const native = bus();
    let asks!: (label: string) => AgentOrder | undefined;
    const series = new SeriesEvents({ on: (event: string, listener: never) => (event === AGENT_ORDER ? (asks = listener) : native.on(event as never, listener)) } as never, parseConfig({ sandboxReaders: false }).sandboxReaders);
    const orders: unknown[] = [];
    const engine = series.engine({
      start(request) {
        orders.push(asks(`${request.meta.name} child 1`)?.readOnly);
        return { id: request.meta.name, meta: request.meta, result: Promise.resolve({ stopReason: "completed" as const, value: 1, agentsStarted: 1 }), cancel() {}, async dispose() {} };
      },
    }, async ({ call }) => {
      const step = { label: "x", prompt: "p", schema: {} };
      await call({ ...step, phase: "Research", readOnly: true });
      await call({ ...step, phase: "Review", by: "rein" });
      await call({ ...step, phase: "Implement" });
    });
    expect((await engine.start({ parent: {} as never, meta: LOOP, subagentProvider: "codex" }).result).stopReason).toBe("completed");
    expect(orders).toEqual(["unsandboxed", "unsandboxed", undefined]);
  });
  it("tells an agent's provider how hard it is to think and which conversation to go on in, and hears back", async () => {
    const native = bus();
    let asks!: (label: string) => AgentOrder | undefined;
    const series = new SeriesEvents({ on: (event: string, listener: never) => (event === AGENT_ORDER ? (asks = listener) : native.on(event as never, listener)) } as never);
    const board = new RunBoard();
    board.listen(series.taps);
    const orders: (AgentOrder | undefined)[] = [];
    const heard: unknown[] = [];
    const asked: unknown[] = [];
    const engine = series.engine({
      start(request) {
        asked.push(request.subagentProvider);
        const info = { id: request.meta.name, meta: request.meta };
        const order = asks(`${request.meta.name} child 1`);
        orders.push(order);
        // DSH refuses options that it does not know.
        expect(Object.keys((request.args as { options: object }).options)).toEqual(["label", "phase", "schema"]);
        native.emit("workflow/agent-start", info, { seq: 1, childId: "w", label: "x" });
        order?.started?.("thread-7");
        order?.spent?.({ input: 10, cached: 8, output: 2 });
        native.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
        return { ...info, result: Promise.resolve({ stopReason: "completed" as const, value: 1, agentsStarted: 1 }), cancel() {}, async dispose() {} };
      },
    }, async ({ call }) => {
      const step = { label: "x", prompt: "p", schema: {}, started: (worker: unknown) => heard.push(worker) };
      await call({ ...step, phase: "Census" });
      await call({ ...step, phase: "Implement", cwd: "/owned", resume: { child: "thread-3", engine: "codex" } });
      await call({ ...step, phase: "Implement", resume: { child: "thread-3", engine: "other" } });
      // Rein's step, and the conversation of another provider is not for it either.
      await call({ ...step, phase: "Review", by: "rein", resume: { child: "thread-3", engine: "codex" } });
      await call({ ...step, phase: "Research", readOnly: true });
    });
    const run = engine.start({ parent: {} as never, meta: LOOP, subagentProvider: "codex", args: { effort: { code: "xhigh" } } });
    expect((await run.result).stopReason).toBe("completed");
    expect(orders.map((order) => order?.cwd)).toEqual([undefined, "/owned", undefined, undefined, undefined]);
    expect(orders.map((order) => [order?.effort, order?.resume?.conversation, order?.readOnly])).toEqual([
      ["medium", undefined, undefined],
      ["xhigh", "thread-3", undefined],
      ["xhigh", undefined, undefined],
      ["xhigh", undefined, true],
      ["xhigh", undefined, true],
    ]);
    expect(parseConfig({}, {}).sandboxReaders).toBe(true);
    expect(parseConfig({}, { DSH_PERMISSION_MODE: "danger-full-access" }).sandboxReaders).toBe(false);
    expect(parseConfig({ sandboxReaders: true }, { DSH_PERMISSION_MODE: "danger-full-access" }).sandboxReaders).toBe(true);
    expect(parseConfig({ sandboxReaders: false }).sandboxReaders).toBe(false);
    expect(asked).toEqual(["codex", "codex", "codex", "rein", "codex"]);
    expect(heard).toEqual(["codex", "codex", "codex", "rein", "codex"].map((engine) => ({ child: "thread-7", engine })));
    expect(board.get(String(run.id))!.agents.map(({ tokens, conversation }) => [tokens, conversation])).toEqual(Array(5).fill([{ input: 10, cached: 8, output: 2 }, "thread-7"]));
    expect(asks("somebody else's child 1")).toBeUndefined();
    // The label is DSH's, so a new version of it has to be looked at.
    expect(readFileSync(createRequire(import.meta.url).resolve("@deepseek-ai/dsh-workflow-ptc"), "utf8")).toContain("label: `${this.meta.name} child ${callId}`");
  });

  it("has a budget of agent calls that its own attempts cannot use up, and names it when one is set lower", async () => {
    const plan = { pipeline: ["dev", "opt"], review: true, publish: true } as never;
    // Discovery and Research; three calls per attempt of both stages; the pull request; three rounds of review and the last look.
    expect(mostCalls(plan, { attempts: 10 } as never)).toBe(2 + 2 * 10 * 3 + 1 + 3 * (10 * 3 + 1) + 1);
    const series = new SeriesEvents(bus() as never);
    const engine = series.engine({ start: (request: { meta: object }) => ({ id: "c", meta: request.meta, result: Promise.resolve({ stopReason: "completed", value: 1, agentsStarted: 1 }), cancel: () => undefined, dispose: async () => undefined }) } as never, async ({ decide }) => {
      for (;;) await decide({ phase: "Opt", prompt: "x", schema: {} });
    }, 48);
    expect(await engine.start({ parent: {} as never, meta: LOOP, maxTotalAgents: 2 }).result).toMatchObject({ stopReason: "error", agentsStarted: 2, error: expect.stringMatching(/2 agent calls.*maxTotalAgents/) });
  });

  it("cancels the active DSH call and stops the series before the next step", async () => {
    const native = bus();
    const series = new SeriesEvents(native as never);
    const child = fakeEngine(native);
    const entered = Promise.withResolvers<void>();
    const engine = series.engine(child as never, async ({ decide }) => {
      const result = decide({ phase: "Opt", prompt: "draft", schema: {} });
      entered.resolve();
      await result;
      throw new Error("should never reach delivery");
    });
    const run = engine.start({ parent: {} as never, meta: LOOP });
    await entered.promise;
    run.cancel("stop");
    expect((await run.result).stopReason).toBe("cancelled");
    expect(child.started[0]!.cancelled).toBe("spur run cancelled");
    expect(child.started).toHaveLength(1);
  });
});
