/**
 * @tack/autodev without a runtime: the Claude-format loader and the shipped
 * loop, the run board fed by the engine's `workflow/*` events, a background
 * launch (job, durable `tool-workflow/*` session records, cancel) against a
 * stand-in engine, and the Autodev panel API.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAutodev, findWorkflow, JUDICIOUS_NOTE, listWorkflows, parseWorkflowSource, PRELUDE, RunBoard } from "../../packages/autodev/src/index.ts";
import type { SavedWorkflow, WorkflowMeta } from "../../packages/autodev/src/catalog.ts";
import { SeriesEvents } from "../../packages/autodev/src/core/engine.ts";
import { Followers, launch, type WorkflowResult } from "../../packages/autodev/src/launch.ts";
import { labRecorder, type RunRecorder } from "../../packages/autodev/src/record.ts";
import { autodevRequest } from "../../packages/autodev/src/web.ts";
import { parseConfig, type Workflows } from "../../packages/autodev/src/host.ts";
import { resumeInterrupted } from "../../packages/autodev/src/resume.ts";
import type { RunView } from "../../packages/autodev/src/runs.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tack-wf-unit-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const FILE = (name: string, extra = "") => `// leading comment
export const meta = {
  name: "${name}",
  description: "d { with a brace } and 'quotes'",
  phases: [{ title: "A", detail: "x" }], // trailing comment
}
${extra}return { ok: true }
`;

/** A loop file written for a test, loaded the way the shipped one is. */
function loopFile(name: string): SavedWorkflow & { meta: WorkflowMeta; body: string } {
  const path = join(project({ [`${name}.js`]: FILE(name) }), `${name}.js`);
  return { name, origin: "bundled", path, ...parseWorkflowSource(readFileSync(path, "utf8")) };
}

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

describe("workflow files", () => {
  it("splits the meta literal from the body, ignoring braces in strings and comments", () => {
    const { meta, body } = parseWorkflowSource(FILE("one"));
    expect(meta).toEqual({ name: "one", description: "d { with a brace } and 'quotes'", phases: [{ title: "A", detail: "x" }] });
    expect(body.trim()).toBe("return { ok: true }");
  });

  it("refuses a file without a meta block, a computed meta, or one missing its description", () => {
    expect(() => parseWorkflowSource("return 1")).toThrow(/export const meta/);
    expect(() => parseWorkflowSource("export const meta = { name: x, description: 'd' }\nreturn 1")).toThrow();
    expect(() => parseWorkflowSource("export const meta = { name: 'n' }\nreturn 1")).toThrow(/description/);
  });

  it("runs only the shipped autodev loop, whatever the working directory holds", () => {
    const root = project({ ".tack/workflows/autodev.js": FILE("autodev"), ".claude/workflows/c.js": FILE("c") });
    expect(listWorkflows(root).map((w) => [w.name, w.origin])).toEqual([["autodev", "bundled"]]);
    expect(findAutodev(root).path).toMatch(/workflows[/\\]autodev\.js$/u);
    expect(() => findWorkflow(root, "c")).toThrow(/available: autodev/);
  });
});

describe("compat prelude", () => {
  it("maps Claude and Grok agent options onto the engine's and keeps the engine's own", async () => {
    const seen: { prompt: string; opts: unknown }[] = [];
    const run = new Function("hook", `return (async () => { const globalThis = { agent: hook }; ${PRELUDE}
      await agent("p1", { label: "a", isolation: "worktree", effort: "high", agentType: "x" });
      await agent("p2", { capability_mode: "read-only", output_schema: { type: "object" }, isolation_worktree: true, provider: "codex", model: "m", phase: "P" });
      await agent("p3"); })()`);
    await run(async (prompt: string, opts: unknown) => void seen.push({ prompt, opts }));
    expect(seen[0]!.opts).toEqual({ label: "a" });
    expect(seen[0]!.prompt).toMatch(/^p1\n\nISOLATION: /);
    expect(seen[1]!.opts).toEqual({ schema: { type: "object" }, provider: "codex", model: "m", phase: "P" });
    expect(seen[1]!.prompt).toMatch(/^READ-ONLY: [\s\S]*p2\n\nISOLATION: /);
    expect(seen[2]).toEqual({ prompt: `p3${JUDICIOUS_NOTE}`, opts: undefined });
    // Every worker, read-only or not, ends its prompt with Judicious and the skill files it names.
    for (const call of seen) expect(call.prompt.endsWith(JUDICIOUS_NOTE)).toBe(true);
    // Every skill file the note names is shipped.
    const files = [...JUDICIOUS_NOTE.matchAll(/^- \w+: (\/\S+SKILL\.md)$/gm)].map((m) => m[1]!);
    expect(files).not.toEqual([]);
    for (const path of files) expect(readFileSync(path, "utf8")).toMatch(/^---\nname: /);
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

function setup(recorder?: RunRecorder) {
  const events = bus();
  const engine = fakeEngine(events);
  const jobs = fakeJobs();
  const board = new RunBoard(undefined, recorder);
  board.listen(events as never);
  const warnings: string[] = [];
  const logger = { warn: (message: string) => void warnings.push(message) };
  const followers = new Followers(events as never, logger);
  const records: { type: string; data: unknown }[] = [];
  const parent = { id: "session-1", session: { id: "session-1", append: (type: string, data: unknown) => void records.push({ type, data }) } };
  const deps = { engine: engine as never, jobs: () => jobs as never, board, logger, maxResultChars: 1000 };
  return { events, engine, jobs, board, followers, records, parent, deps, warnings };
}

describe("launching a saved workflow", () => {
  it("runs it as an owned job, writes DSH's workflow records to the session, and settles the job with the value", async () => {
    const t = setup();
    const workflow = loopFile("x");
    const launched = launch(t.deps, t.followers, { workflow, args: { a: 1 }, provider: "codex", parent: t.parent as never, cwd: "/w", toolCall: { callId: "call-1" } });
    expect(launched.jobId).toBe("workflow-1");
    const request = t.engine.started[0]!.request;
    expect(request.subagentProvider).toBe("codex");
    expect(request.args).toEqual({ a: 1 });
    expect(String(request.script)).toContain(PRELUDE);
    expect(t.jobs.jobs[0]!.spec).toMatchObject({ kind: "autodev", label: "x", owner: "session-1", toolCall: { callId: "call-1" } });
    await Promise.resolve();
    const info = { id: launched.runId, meta: workflow.meta };
    t.events.emit("workflow/phase", info, "A");
    t.events.emit("workflow/agent-start", info, { seq: 1, label: "w", phase: "A", childId: "child-1" });
    t.events.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
    t.engine.started[0]!.settle({ value: { ok: true }, stopReason: "completed", agentsStarted: 1 });
    expect(await t.jobs.jobs[0]!.outcome).toEqual({ status: "completed", detail: "1 agent", result: 'workflow "x" completed (1 agent).\nReturn value:\n{\n  "ok": true\n}' });
    expect(t.records.map((record) => record.type)).toEqual(["tool-workflow/run-start", "tool-workflow/agent-start", "tool-workflow/agent-end", "tool-workflow/run-end"]);
    expect(t.records[1]!.data).toEqual({ runId: launched.runId, seq: 1, label: "w", phase: "A", childId: "child-1" });
    expect(t.jobs.jobs[0]!.progress).toEqual(["A"]);
    const run = t.board.get(launched.runId)!;
    expect(run).toMatchObject({ status: "completed", value: { ok: true }, saved: { provider: "codex", sessionId: "session-1", jobId: "workflow-1", origin: "bundled" } });
  });

  it("cancels from the board and settles the job killed", async () => {
    const t = setup();
    const workflow = findWorkflow(project({}), "autodev");
    const launched = launch(t.deps, t.followers, { workflow, provider: "codex", parent: t.parent as never, cwd: "/w" });
    await Promise.resolve();
    expect(t.board.canCancel(launched.runId)).toBe(true);
    expect(t.board.cancel(launched.runId)).toBe(true);
    expect(t.engine.started[0]!.cancelled).toBe("cancelled by its owner (Autodev panel or tack autodev cancel)");
    expect(await t.jobs.jobs[0]!.outcome).toEqual({ status: "killed" });
    expect((await launched.result).stopReason).toBe("cancelled");
    expect(t.board.get(launched.runId)!.status).toBe("cancelled");
  });

  it("runs in the foreground when asked, and the caller's abort cancels it", async () => {
    const t = setup();
    const workflow = findWorkflow(project({}), "autodev");
    const abort = new AbortController();
    const launched = launch(t.deps, t.followers, { workflow, provider: "spawn", parent: t.parent as never, cwd: "/w", background: false, signal: abort.signal });
    expect(launched.jobId).toBeUndefined();
    expect(t.jobs.jobs).toHaveLength(0);
    abort.abort();
    expect((await launched.result).stopReason).toBe("cancelled");
    expect(t.engine.started[0]!.cancelled).toBe("parent step aborted");
  });

  it("keeps running when the session refuses a record, and warns once", async () => {
    const t = setup();
    const parent = { id: "s", session: { id: "s", append: () => { throw new Error("closed"); } } };
    const launched = launch(t.deps, t.followers, { workflow: findWorkflow(project({}), "autodev"), provider: "codex", parent: parent as never, cwd: "/w" });
    t.engine.started[0]!.settle({ value: 1, stopReason: "completed", agentsStarted: 0 });
    expect((await launched.result).stopReason).toBe("completed");
    expect(t.warnings).toHaveLength(1);
  });
});

describe("Autodev panel API", () => {
  function api(overrides: Partial<Workflows> = {}, get: (name: string) => unknown = () => undefined) {
    const board = new RunBoard();
    const workflows = { board, run: () => { throw new Error("not here"); }, ...overrides } as Workflows;
    return (request: Request) => autodevRequest({ workflows, config: { provider: "codex", maxResultChars: 1000, persist: false, resumeOnStart: false }, get }, request);
  }

  it("describes the loop and lists only the runs it started", async () => {
    const handler = api();
    const listed = await (await handler(new Request("http://h/api/tack/autodev"))).json() as { autodev: { name: string; phases: string[] }; provider: string; runs: unknown[] };
    expect(listed.autodev.name).toBe("autodev");
    expect(listed.autodev.phases[0]).toBe("Bootstrap");
    expect(listed).toMatchObject({ provider: "codex", runs: [] });
    expect((await handler(new Request("http://h/api/tack/autodev?run=nope"))).status).toBe(404);
  });

  it("refuses a run without a session or outside the web composition, and a cancel it cannot perform", async () => {
    const handler = api();
    const post = (body: unknown) => handler(new Request("http://h/api/tack/autodev", { method: "POST", body: JSON.stringify(body) }));
    expect((await post({ action: "run" })).status).toBe(400);
    expect((await post({ action: "run", session: "s" })).status).toBe(503);
    expect((await post({ action: "run", session: "s", args: [1] })).status).toBe(400);
    expect((await post({ action: "cancel", run: "nope" })).status).toBe(409);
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
        return { runId: "run-1", jobId: "job-1", provider: "codex", result: Promise.resolve({ stopReason: "completed", agentsStarted: 0 }), workflow: { name: "autodev", path: "/a.js" } } as never;
      },
    }, (name) => services[name]);
    const response = await handler(new Request("http://h/api/tack/autodev", { method: "POST", body: JSON.stringify({ action: "run", workspace: root }) }));
    const body = await response.json() as { sessionId: string; runId: string };
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ runId: "run-1", jobId: "job-1" });
    expect(body.sessionId).toMatch(/^session-/);
    expect(registered).toEqual([realpathSync(root)]);
    expect(created).toEqual([{ sessionId: body.sessionId, workspaceId: "ws-1", agentPreset: "default" }]);
    expect(renamed).toEqual([{ sessionId: body.sessionId, title: "Autodev" }]);
    expect(parent).toBe(agent);
    const missing = await handler(new Request("http://h/api/tack/autodev", { method: "POST", body: JSON.stringify({ action: "run", workspace: join(root, "gone") }) }));
    expect(missing.status).toBe(404);
  });
});

describe("recording runs in the session's workspace", () => {
  it("writes a run started here as an execution: phases and agents in the journal, log lines, the value, the final status", async () => {
    const root = mkdtempSync(join(tmpdir(), "workflows-ws-"));
    const cwd = join(root, "sub");
    mkdirSync(cwd);
    const t = setup(labRecorder(() => [root]));
    const workflow = loopFile("x");
    const launched = launch(t.deps, t.followers, { workflow, provider: "codex", parent: t.parent as never, cwd });
    await Promise.resolve();
    const info = { id: launched.runId, meta: workflow.meta };
    t.events.emit("workflow/phase", info, "A");
    t.events.emit("workflow/agent-start", info, { seq: 1, label: "w", phase: "A", childId: "child-1" });
    t.events.emit("workflow/log", info, "hello");
    t.events.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
    t.engine.started[0]!.settle({ value: { ok: true }, stopReason: "completed", agentsStarted: 1 });
    await t.jobs.jobs[0]!.outcome;
    const runs = join(root, "projects", "autodev", "experiments", "x", "runs");
    const [run] = readdirSync(runs);
    const execution = join(runs, run!, "executions", "e01");
    expect(JSON.parse(readFileSync(join(execution, "execution.json"), "utf8"))).toMatchObject({ status: "succeeded", executor: { plugin: "@tack/autodev", dsh_session_id: "session-1", workflow_run: launched.runId, provider: "codex" } });
    const journal = JSON.parse(readFileSync(join(execution, "workflow.json"), "utf8")) as { task_configs: { task_id: string; status: string }[] };
    expect(journal.task_configs.map((task) => [task.task_id, task.status])).toEqual([["A", "completed"], ["agent-1", "completed"]]);
    expect(readFileSync(join(execution, "run.log"), "utf8")).toBe("hello\n");
    expect(JSON.parse(readFileSync(join(execution, "out", "result.json"), "utf8"))).toEqual({ ok: true });
  });

  it("persists call ownership independently of script phase, sequence and completion order", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownership-"));
    dirs.push(root);
    const t = setup(labRecorder(() => [root]));
    const workflow = loopFile("x");
    const run = launch(t.deps, t.followers, { workflow, provider: "codex", parent: t.parent as never, cwd: root });
    await Promise.resolve();
    const info = { id: run.runId, meta: workflow.meta };
    t.events.emit("workflow/phase", info, "Census");
    for (const agent of [{ seq: 7, phase: "Verify" }, { seq: 3, phase: "Research" }, { seq: 2 }]) {
      t.events.emit("workflow/agent-start", info, { ...agent, label: "parallel", childId: String(agent.seq) });
    }
    t.events.emit("workflow/agent-end", info, { seq: 3, outcome: "completed" });
    const response = await autodevRequest({ workflows: { board: t.board } as Workflows, config: { provider: "codex", maxResultChars: 1000, persist: false, resumeOnStart: false }, get: () => undefined }, new Request("http://h/api/tack/autodev?run=" + run.runId));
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
    const workflow = { ...loopFile("x"), meta: { name: "x", description: "", phases: [{ title: "Census" }, { title: "Implement" }] } };
    const run = launch(t.deps, t.followers, { workflow, provider: "codex", parent: t.parent as never, cwd: root });
    await Promise.resolve();
    const info = { id: run.runId, meta: workflow.meta };
    t.events.emit("workflow/phase", info, "Census");
    t.events.emit("workflow/agent-start", info, { seq: 1, label: "census-w1", childId: "1" });
    t.events.emit("workflow/agent-end", info, { seq: 1, outcome: "completed" });
    t.events.emit("workflow/log", info, "census w1: two (gaps 4, taking eri, df)");
    t.events.emit("workflow/phase", info, "Implement");
    t.events.emit("workflow/agent-start", info, { seq: 2, label: "impl-eri", phase: "Implement", childId: "2" });
    t.events.emit("workflow/agent-end", info, { seq: 2, outcome: "completed" });
    t.events.emit("workflow/log", info, "an unrelated line");
    t.engine.started[0]!.settle({ value: null, stopReason: "completed", agentsStarted: 2 });
    await t.jobs.jobs[0]!.outcome;
    const runs = join(root, "projects", "autodev", "experiments", "x", "runs");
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
    const workflow = loopFile("x");
    launch(t.deps, t.followers, { workflow, provider: "codex", parent: t.parent as never, cwd: outside });
    await Promise.resolve();
    t.engine.started[0]!.settle({ value: 1, stopReason: "completed", agentsStarted: 0 });
    await t.jobs.jobs[0]!.outcome;
    expect(existsSync(join(outside, "projects"))).toBe(false);
  });
});

describe("resumeOnStart", () => {
  const run = (id: string, status: RunView["status"], saved?: RunView["saved"]): RunView => ({ id, name: "autodev", description: "", phases: [], status, agents: [{ seq: 1, label: "w", childId: "c1", outcome: "running", startedAt: "t" }], lines: [], startedAt: "t", ...(saved !== undefined && { saved }) });
  const saved = (sessionId: string): NonNullable<RunView["saved"]> => ({ path: "/a.js", origin: "bundled", provider: "claude-code", sessionId, cwd: "/w", args: { target: sessionId } });

  it("runs each run the restart cut off again, same args and provider in the same session, and says so on the old run", async () => {
    const stored = [run("old-1", "running", saved("s1")), run("old-2", "running", saved("gone")), run("done-1", "completed", saved("s1")), run("foreign", "running")];
    let kept: RunView[] = [];
    const board = new RunBoard(undefined, undefined, { load: () => structuredClone(stored), save: (runs) => void (kept = runs) });
    const started: { args?: unknown; provider?: string; parent: unknown }[] = [];
    const workflows = { run: (request: (typeof started)[number]) => { started.push(request); return { runId: `new-${started.length}`, result: Promise.resolve() }; } };
    const agents: Record<string, unknown> = { s1: { id: "agent-s1" } };
    const logs: string[] = [];
    await resumeInterrupted(board, workflows as never, async (id) => {
      if (agents[id] === undefined) throw new Error(`session ${id} cannot be opened`);
      return agents[id] as never;
    }, { info: (m) => void logs.push(m), warn: (m) => void logs.push(`warn ${m}`) });

    expect(started).toEqual([{ args: { target: "s1" }, provider: "claude-code", parent: { id: "agent-s1" } }]);
    board.flush();
    expect(kept.find((r) => r.id === "old-1")).toMatchObject({ status: "error", error: expect.stringContaining("resumed as new-1") });
    expect(kept.find((r) => r.id === "old-2")!.error).not.toContain("resumed");
    expect(logs.some((m) => m.startsWith("warn") && m.includes("old-2") && m.includes("cannot be opened"))).toBe(true);
  });

  it("is off unless asked, and needs the board to be kept", () => {
    expect(parseConfig({}).resumeOnStart).toBe(false);
    expect(parseConfig({ resumeOnStart: true }).resumeOnStart).toBe(true);
    expect(() => parseConfig({ resumeOnStart: "yes" })).toThrow(/must be a boolean/);
    expect(() => parseConfig({ resumeOnStart: true, persist: false })).toThrow(/needs persist/);
  });
});


describe("AutoDev pipeline execution on DSH", () => {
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
    const run = engine.start({ script: "", parent: {} as never, meta: loopFile("series").meta });
    const other = { id: "unrelated", meta: loopFile("other").meta };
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
    const run = engine.start({ script: "", parent: {} as never, meta: loopFile("series").meta });
    await entered.promise;
    run.cancel("stop");
    expect((await run.result).stopReason).toBe("cancelled");
    expect(child.started[0]!.cancelled).toBe("AutoDev series cancelled");
    expect(child.started).toHaveLength(1);
  });
});
