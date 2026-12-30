/**
 * Resilience, fail-fast, minimal-rework, and race-condition regression suite for Spur:
 * R1 (culprits snapshot), R2 (draining & merge safety), R3 (sync board flush),
 * F1 (fatal env errors), F2 (stall watchdog), F3 (pre-Port CPU quick check),
 * F4 (host preflight + merge-refusal backpressure),
 * M1 (verified mergeQueue restore), M2 (optimize baseSha reset), M3 (suite cache), M4 (bootstrap cache).
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_ORDER, type AgentOrder } from "../../packages/devkit/src/index.ts";
import type { Fact } from "../../packages/spur/src/facts.ts";
import { Evaluator } from "../../packages/spur/src/benchmark/execute.ts";
import { SeriesEvents } from "../../packages/spur/src/core/engine.ts";
import { classifyCiFailure, diagnoseCiChecks, shouldProposePreCommitRule } from "../../packages/spur/src/loop/ci.ts";
import { classifyError, FatalRunError } from "../../packages/spur/src/loop/errors.ts";
import { DepGraph } from "../../packages/spur/src/loop/deps.ts";
import { repository, type Repository } from "../../packages/spur/src/loop/git.ts";
import { runHealthCheck } from "../../packages/spur/src/loop/health.ts";
import { Journal, readJournalMeta } from "../../packages/spur/src/loop/journal.ts";
import { LOOP } from "../../packages/spur/src/loop/meta.ts";
import { ParetoAllocator, paretoFrontier, parseResourceLog } from "../../packages/spur/src/loop/pareto.ts";
import { runPreflight } from "../../packages/spur/src/loop/preflight.ts";
import { type ClusterStatus, nextSize, pickCluster } from "../../packages/spur/src/loop/throttle.ts";
import { trunk as trunkOf } from "../../packages/spur/src/loop/trunk.ts";
import type { Message } from "../../packages/spur/src/loop/types.ts";
import { carryOn, resumable, resumeRun } from "../../packages/spur/src/resume.ts";
import { RunBoard, type RunView } from "../../packages/spur/src/runs.ts";
import { spurRequest } from "../../packages/spur/src/web.ts";
import { happy, NO_GIT, runSpur } from "../spur-loop.ts";
import { fakeGitHub } from "../spur-github.ts";
import { fakePlane } from "../spur-plane.ts";
import { clearWorlds, world } from "../spur-world.ts";

const dirs: string[] = [];
afterEach(() => {
  clearWorlds();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("P0: race conditions, board durability, fatal errors, and stall watchdog", () => {
  it("R1: suiteRound attributes failures only among merges present in the tested commit, never newer merges", async () => {
    const suiteStarted = Promise.withResolvers<void>();
    const releaseSuite = Promise.withResolvers<void>();
    const bMerged = Promise.withResolvers<void>();
    const culpritPrompts: string[] = [];

    const w = world(
      { a: { a: "1", bad: "1" }, b: { b: "1" } },
      {
        "impl-b": async (tree) => {
          await suiteStarted.promise;
          w.git("worktree", "add", "-q", "-b", "spur/b", tree, "dev");
          w.commit("b", { b: "1" });
          return { status: "green", summary: "", worktree_path: tree, branch: "spur/b" };
        },
        "culprits-": (_dir, prompt) => {
          culpritPrompts.push(prompt);
          // Even if the LLM erroneously blames `b` (merged while suite was running), host must ignore `b`.
          return { cause: "branches", summary: "blames both", culprits: [{ slug: "b", why: "innocent" }, { slug: "a", why: "bad" }] };
        },
      },
    );

    let triggered = false;
    const origTest = w.trunk.test.bind(w.trunk);
    const origLand = w.trunk.land.bind(w.trunk);
    const trunk = {
      ...w.trunk,
      test: async (commit: string) => {
        // Trigger only on the suite run that tests `a` (before `b` merges), not the initial baseline dev commit.
        if (!triggered && w.git("ls-tree", "--name-only", commit).split("\n").includes("bad")) {
          triggered = true;
          suiteStarted.resolve();
          await bMerged.promise;
        }
        return origTest(commit);
      },
      land: async () => {
        const res = await origLand();
        if (res === "landed" && w.inDev().includes("b")) bMerged.resolve();
        return res;
      },
    };

    const run = await w.run({ agents: 2, max_item_attempts: 1 }, { trunk });
    expect(culpritPrompts.length).toBeGreaterThanOrEqual(1);
    expect(culpritPrompts[0]).toContain('"slug":"a"');
    expect(culpritPrompts[0]).not.toContain('"slug":"b"');
    // `b` was NOT reverted and stayed landed; `a` was taken out.
    expect(run.value.landed).toEqual(["b"]);
    expect(w.inDev()).toContain("b");
    expect(w.inDev()).not.toContain("bad");
    releaseSuite.resolve();
  });

  it("R2: graceful --after-steps draining stops new dispatches and waits for an in-flight merge before cancelling", async () => {
    const mergeEntered = Promise.withResolvers<void>();
    const releaseMerge = Promise.withResolvers<void>();
    let mergeFinished = false;
    const abort = new AbortController();
    const ending = new AbortController();

    const w = world({ a: { a: "1" }, b: { b: "1" } }, {});
    const origLand = w.trunk.land.bind(w.trunk);
    const trunk = {
      ...w.trunk,
      land: async () => {
        mergeEntered.resolve();
        await releaseMerge.promise;
        const res = await origLand();
        mergeFinished = true;
        return res;
      },
    };

    const pending = w.run(
      { agents: 1, max_waves: 2 },
      { trunk, signal: abort.signal, ending: ending.signal, cancel: (reason) => abort.abort(reason) },
    );
    await mergeEntered.promise;
    ending.abort();
    await new Promise((r) => setTimeout(r, 40));
    expect(abort.signal.aborted).toBe(false);
    releaseMerge.resolve();
    await expect(pending).rejects.toBe("ended after its steps");
    expect(mergeFinished).toBe(true);
    expect(w.inDev()).toContain("a");
  });

  it("R3: RunBoard flushes synchronously on adopt, cutOff, resumedAs, and notResumed", () => {
    let saves = 0;
    const store = { load: (): RunView[] => [], save: () => { saves += 1; } };
    const board = new RunBoard(undefined, undefined, store);
    const events = new EventEmitter();
    board.listen(events as never);
    events.emit("workflow/start", { id: "r1", meta: LOOP });
    expect(saves).toBe(0);
    board.adopt("r1", { provider: "codex", sessionId: "s1", cwd: "/" }, { cancel() {} });
    expect(saves).toBe(1);
    board.cutOff("r1");
    expect(saves).toBe(2);
    board.resumedAs("r1", "r2");
    expect(saves).toBe(3);
    board.notResumed("r1", "fatal");
    expect(saves).toBe(4);
  });

  it("F1: fatal environment errors halt immediately with 0 retries and block auto-resume", async () => {
    expect(classifyError(new Error("Codex: Usage limit reached (code: usageLimitExceeded)"))).toBe("fatal");
    expect(classifyError(new Error("ENOSPC: no space left on device"))).toBe("fatal");
    expect(classifyError(new Error("429 Too Many Requests"))).toBe("transient");
    expect(classifyError(new FatalRunError("bad auth"))).toBe("fatal");

    let implTries = 0;
    const base = happy();
    const run = await runSpur(
      { optimize_rounds: 0, max_waves: 1, agents: 2 },
      (prompt, label) => {
        if (label.startsWith("impl-")) {
          implTries += 1;
          throw new Error("Codex: Usage limit reached (code: usageLimitExceeded)");
        }
        return base(prompt, label);
      },
    );
    expect(implTries).toBe(1);
    expect(run.value.status).toBe("fatal_env");
    expect((run.value as unknown as { fatal_error?: string }).fatal_error).toContain("usageLimitExceeded");

    // Auto-resume (carryOn) must refuse a run that stopped on a fatal env error.
    const board = new RunBoard();
    const bus = new EventEmitter();
    board.listen(bus as never);
    bus.emit("workflow/start", { id: "f1", meta: LOOP });
    board.adopt("f1", { provider: "codex", sessionId: "s", cwd: "/" }, { cancel() {} });
    board.settle("f1", { stopReason: "completed", agentsStarted: 1, value: { status: "fatal_env" } }, true);
    let resumed = 0;
    const warned: string[] = [];
    await carryOn(
      {
        board,
        workflows: { run: () => ((resumed += 1), { runId: "f2", provider: "codex", name: "spur", result: Promise.resolve({ stopReason: "completed", value: null, agentsStarted: 0 }) }) },
        agentOf: async () => ({}) as never,
        journals: undefined,
        logger: { info: () => undefined, warn: (m) => void warned.push(m) },
      },
      "f1",
    );
    expect(resumed).toBe(0);
    expect(warned.join("\n")).toContain("fatal environment error");
  });

  it("F2: SeriesEvents stall watchdog aborts silent workers and keeps active workers alive", async () => {
    const native = new EventEmitter();
    let asks!: (label: string) => AgentOrder | undefined;
    const series = new SeriesEvents({
      on: (event: string, listener: never) => (event === AGENT_ORDER ? (asks = listener) : native.on(event, listener)),
    } as never);

    // 1) Silent heartbeat-capable worker (claims AGENT_ORDER) stalls and is aborted with `stalled:`.
    const stalledEngine = series.engine(
      {
        start(request) {
          asks(`${request.meta.name} child 1`);
          const cancelled = Promise.withResolvers<void>();
          return {
            id: request.meta.name,
            meta: request.meta,
            result: cancelled.promise.then(() => ({ stopReason: "cancelled" as const, value: undefined, agentsStarted: 1 })),
            cancel: () => cancelled.resolve(),
            dispose: async () => undefined,
          };
        },
      },
      async ({ call }) => call({ label: "hang", phase: "Implement", prompt: "go", schema: {} }),
      10,
      80,
    );
    const stalledRes = await stalledEngine.start({ parent: {} as never, meta: LOOP }).result;
    expect(stalledRes.stopReason).toBe("error");
    expect(stalledRes.error).toContain("stalled: hang was silent");

    // 2) Active worker emitting `heard({ type: "alive" })` survives past stallTimeoutMs and succeeds.
    const aliveEngine = series.engine(
      {
        start(request) {
          const order = asks(`${request.meta.name} child 1`);
          let timer: ReturnType<typeof setInterval> | undefined;
          const result = new Promise<{ stopReason: "completed"; value: { ok: boolean }; agentsStarted: number }>((resolve) => {
            timer = setInterval(() => order?.heard?.({ type: "alive" }), 25);
            setTimeout(() => {
              clearInterval(timer);
              resolve({ stopReason: "completed", value: { ok: true }, agentsStarted: 1 });
            }, 160);
          });
          return {
            id: request.meta.name,
            meta: request.meta,
            result,
            cancel: () => clearInterval(timer),
            dispose: async () => undefined,
          };
        },
      },
      async ({ call }) => call({ label: "steady", phase: "Implement", prompt: "go", schema: {} }),
      10,
      80,
    );
    const aliveRes = await aliveEngine.start({ parent: {} as never, meta: LOOP }).result;
    expect(aliveRes).toMatchObject({ stopReason: "completed", value: { ok: true } });

    // 3) P0-5: Non-Codex provider (never queries AGENT_ORDER) and worker waiting in `command_start` (molq job wait) are NOT killed.
    const nonCodexEngine = series.engine(
      {
        start(request) {
          return {
            id: request.meta.name,
            meta: request.meta,
            result: new Promise((resolve) => setTimeout(() => resolve({ stopReason: "completed" as const, value: { nonCodex: true }, agentsStarted: 1 }), 140)),
            cancel: () => undefined,
            dispose: async () => undefined,
          };
        },
      },
      async ({ call }) => call({ label: "claude", phase: "Implement", prompt: "go", schema: {} }),
      10,
      60,
    );
    expect(await nonCodexEngine.start({ parent: {} as never, meta: LOOP }).result).toMatchObject({ stopReason: "completed", value: { nonCodex: true } });

    const commandWaitEngine = series.engine(
      {
        start(request) {
          const order = asks(`${request.meta.name} child 1`);
          order?.heard?.({ type: "command_start", text: "molq job wait" });
          return {
            id: request.meta.name,
            meta: request.meta,
            result: new Promise((resolve) =>
              setTimeout(() => {
                order?.heard?.({ type: "command", text: "molq job wait" });
                resolve({ stopReason: "completed" as const, value: { waited: true }, agentsStarted: 1 });
              }, 140),
            ),
            cancel: () => undefined,
            dispose: async () => undefined,
          };
        },
      },
      async ({ call }) => call({ label: "molq-wait", phase: "Port", prompt: "go", schema: {} }),
      10,
      60,
    );
    expect(await commandWaitEngine.start({ parent: {} as never, meta: LOOP }).result).toMatchObject({ stopReason: "completed", value: { waited: true } });
  });
});

describe("P1 & P2: preflight, backpressure, minimal rework, and idempotent anchors", () => {
  it("does not start where git knows no name to commit under", async () => {
    const dir = tempDir("spur-nameless-");
    execFileSync("git", ["init", "-q", "-b", "dev", dir]);
    // As on a machine whose owner never set one, whatever this machine has.
    execFileSync("git", ["-C", dir, "config", "user.useConfigOnly", "true"]);
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"]);
    const kept = { ...process.env };
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" });
    for (const name of ["GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete process.env[name];
    try {
      const run = await runSpur({ target_branch: "dev" }, happy(), { repository: repository(dir) });
      expect(JSON.stringify(run.value)).toContain("git knows no name to commit under");
      expect(run.labels).toEqual([]);
      execFileSync("git", ["-C", dir, "config", "user.name", "t"]);
      execFileSync("git", ["-C", dir, "config", "user.email", "t@t"]);
      expect(await repository(dir).preflight!("dev", true)).toBeUndefined();
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in kept)) delete process.env[name];
      Object.assign(process.env, kept);
    }
  });

  it("F4: preflight fails fast on missing target branch or unfinished git merge with 0 agent calls", async () => {
    const dir = tempDir("spur-preflight-");
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "dev");
    for (const [key, value] of [["user.name", "t"], ["user.email", "t@t"]] as const) git("config", key, value);
    git("commit", "-q", "--allow-empty", "-m", "init");

    const missing = await runSpur({ target_branch: "no-such-branch" }, happy(), { repository: repository(dir) });
    expect(missing.calls).toHaveLength(0);
    expect(missing.value).toMatchObject({ status: "blocked", summary: expect.stringContaining('target branch "no-such-branch" does not exist') });

    writeFileSync(join(dir, ".git", "MERGE_HEAD"), "0000000000000000000000000000000000000000\n");
    const dirty = await runPreflight(repository(dir), { targetBranch: "dev", merge: { check: "true", suites: ["true"] } }, dir);
    expect(dirty.ok).toBe(false);
    expect(dirty.reason).toContain("MERGE_HEAD");
  });

  it("F3: CPU quick check fails fast before submitting expensive GPU Port jobs", async () => {
    const w = world({ a: { left: "1", right: "1" } }, { "repair-a": () => ({ status: "red", summary: "still broken" }) });
    const run = await w.run({ backends: ["cpu", "cuda"], max_item_attempts: 1, max_repair_rounds: 1 });
    expect(run.labels).toContain("impl-a");
    expect(run.labels).not.toContain("port-a-cuda");
    expect(run.value.blocked).toMatchObject([{ slug: "a" }]);
  });

  it("F4b: merge-refusal backpressure pauses new Research/Implement dispatches while trunk refuses merges", async () => {
    let statePolls = 0;
    let releasePause = false;
    let bResearchedDuringRefusal = false;
    let refusalActive = false;

    const w = world(
      { a: { a: "1" }, b: { b: "1" } },
      {
        "research-b": () => {
          if (refusalActive) bResearchedDuringRefusal = true;
          return { status: "ok", algorithm: "a", oracle_files: "f", plan: "p", touches: ["b"] };
        },
      },
    );
    const origLand = w.trunk.land.bind(w.trunk);
    const trunk = {
      ...w.trunk,
      state: async () => {
        statePolls += 1;
        if (statePolls >= 3) {
          refusalActive = false;
          releasePause = true;
          return "changed";
        }
        return "locked";
      },
      land: async () => {
        if (!releasePause) {
          refusalActive = true;
          return { refused: "checked out elsewhere" } as const;
        }
        return origLand();
      },
    };
    const run = await w.run({ agents: 1, max_waves: 1 }, { trunk });
    expect(statePolls).toBeGreaterThanOrEqual(3);
    expect(bResearchedDuringRefusal).toBe(false);
    expect(run.value.landed.sort()).toEqual(["a", "b"]);
  });

  it("M1: restarts restore verified items straight to mergeQueue without replaying steps or waiting on file locks", async () => {
    const dir = tempDir("spur-m1-");
    const first = Journal.open("one", { dir });
    const abort = new AbortController();
    const base = happy({
      deliver: () => {
        abort.abort("restart");
        throw new Error("aborted");
      },
    });
    await expect(runSpur({ optimize_rounds: 0, max_waves: 1, agents: 2 }, base, { journal: first, signal: abort.signal })).rejects.toBe("restart");
    expect(first.past().verified["df-mp2"]).toBeDefined();
    first.close();

    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runSpur({ optimize_rounds: 0, max_waves: 1, agents: 2 }, happy(), { journal: second });
    second.close();
    expect(rest.value.landed).toEqual(["df-mp2"]);
    expect(rest.labels.filter((l) => l.includes("df-mp2"))).toEqual([]);
  });

  it("M3: suite cache skips redundant complete suites on the exact same known-red HEAD after restart", async () => {
    const dir = tempDir("spur-m3-");
    const w = world({ a: { a: "1" } }, { census: () => ({ gaps_remaining: 0, items: [], summary: "" }) });
    const head = w.git("rev-parse", "dev");
    const journal = Journal.open("suite-cache", { dir });
    journal.write({ e: "broken", slug: "old", tests: ["bad-old"], why: "bad-old" });
    journal.write({ e: "suite", commit: head, ok: false, reds: 1, onlyKnown: true });
    let suiteCalls = 0;
    const trunk = { ...w.trunk, test: async (commit: string) => ((suiteCalls += 1), w.trunk.test(commit)) };
    await w.run({ max_waves: 1 }, { journal, trunk });
    journal.close();
    expect(suiteCalls).toBe(0);
  });

  it("M2 & M4: Optimize records step_base and resets dirty worktree on restart; bootstrap cache ignores ledger changes", async () => {
    const dir = tempDir("spur-m2-");
    const resets: [string, string][] = [];
    const repo: Repository = {
      ...NO_GIT,
      worktreeHead: async () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      resetWorktree: async (wt, sha) => (resets.push([wt, sha]), true),
    };
    const abort = new AbortController();
    const first = Journal.open("one", { dir });
    await expect(
      runSpur(
        { optimize_rounds: 1, max_waves: 1, ledger: "LEDGER_A.md" },
        (prompt, label) => {
          if (label === "optimize-df-mp2-1") abort.abort("restart");
          abort.signal.throwIfAborted();
          return happy()(prompt, label);
        },
        { journal: first, repository: repo, signal: abort.signal },
      ),
    ).rejects.toBe("restart");
    first.close();

    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runSpur({ optimize_rounds: 1, max_waves: 1, ledger: "LEDGER_B.md" }, happy(), { journal: second, repository: repo });
    second.close();
    expect(resets).toEqual([["/w/df", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]]);
    expect(rest.labels).not.toContain("bootstrap");
    expect(rest.value.landed).toEqual(["df-mp2"]);
  });

  it("Pipeline cleanup: Evaluator.cleanup() removes .molab/spur/<runId> scratch directory", () => {
    const dir = tempDir("spur-eval-clean-");
    const evalDir = join(dir, "eval");
    mkdirSync(evalDir, { recursive: true });
    writeFileSync(join(evalDir, "evaluate"), "#!/bin/sh\nexit 0\n");
    const ev = new Evaluator(
      { checkout: dir, labRoot: dir, evaluator: evalDir } as never,
      { sessionId: "s1", runId: "run-clean-1", signal: new AbortController().signal, local: true, log: () => undefined },
    );
    const scratch = join(dir, ".molab", "spur", "run-clean-1");
    expect(existsSync(scratch)).toBe(true);
    writeFileSync(join(scratch, "leftover.json"), "{}");
    ev.cleanup();
    expect(existsSync(scratch)).toBe(false);
  });
});

describe("Dynamic load balancing, periodic health checks, and branch alignment", () => {
  it("L1 & L3: low-concurrency pacing, burst fast-drop, and sticky least-loaded cluster selection", () => {
    // Low-concurrency run (size=4) throttles at 8 requests instead of waiting forever for 20.
    expect(nextSize({ size: 4, limit: 4, served: 4, lost: 4, finished: 1, finishedBefore: 2 })).toBe(2);
    // Sudden burst of consecutive losses triggers fast drop even below sample floor.
    expect(nextSize({ size: 16, limit: 16, served: 1, lost: 3, finished: 0, finishedBefore: 0, burstLost: 3 })).toBe(11);

    const load = new Map<string, ClusterStatus>([
      ["gpu-a", { running: 5, queued: 4, open: true }],
      ["gpu-b", { running: 1, queued: 0, open: true }],
      ["gpu-c", { running: 0, queued: 0, open: false }],
    ]);
    const assigned = new Map<string, string>();
    // Picks least-loaded open cluster `gpu-b`, skipping closed `gpu-c`.
    expect(pickCluster("df-mp2", ["gpu-a", "gpu-b", "gpu-c"], load, assigned)).toBe("gpu-b");
    // Sticky: stays on `gpu-b` even if `gpu-a` becomes slightly less loaded, preserving incremental builds.
    load.set("gpu-a", { running: 0, queued: 0, open: true });
    load.set("gpu-b", { running: 2, queued: 0, open: true });
    expect(pickCluster("df-mp2", ["gpu-a", "gpu-b", "gpu-c"], load, assigned)).toBe("gpu-b");
    // Failover: if sticky `gpu-b` closes, moves to least-loaded open cluster `gpu-a`.
    load.set("gpu-b", { running: 0, queued: 0, open: false });
    expect(pickCluster("df-mp2", ["gpu-a", "gpu-b", "gpu-c"], load, assigned)).toBe("gpu-a");
  });

  it("H1 & H2: periodic health probe triggers disk cleanup, hard-floor halt, external head sync, and diverged greenAt reset", async () => {
    let cleaned = 0;
    let wakes = 0;
    const facts: Fact[] = [];
    const logs: string[] = [];
    const baseRun = {
      state: {
        halt: undefined as string | undefined,
        draining: false,
        fatalError: undefined as string | undefined,
        head: "1111111111111111111111111111111111111111" as string | undefined,
        greenAt: "0000000000000000000000000000000000000000" as string | undefined,
        clusterLoad: new Map<string, ClusterStatus>(),
      },
      deps: { cwd: "/repo", clusterLoad: async () => ({ "gpu-a": { running: 1, queued: 2, open: true } }) },
      repository: {
        contains: async () => false,
        head: async () => "2222222222222222222222222222222222222222",
      },
      trunk: { head: async () => "2222222222222222222222222222222222222222" },
      branch: "dev",
      log: (m: string) => void logs.push(m),
      fact: (one: Fact) => void facts.push(one),
      wake: () => void (wakes += 1),
    };
    const last = { finishItems: async () => void (cleaned += 1) };

    // 1) Soft disk pressure triggers proactive cleanup + external head move + diverged greenAt clear + clusterLoad refresh.
    await runHealthCheck(baseRun as never, last as never, {
      softFreeBytes: 5_000,
      hardFreeBytes: 1_000,
      freeBytesOf: () => 3_000,
    });
    expect(cleaned).toBe(1);
    expect(baseRun.state.halt).toBeUndefined();
    expect(baseRun.state.head).toBe("2222222222222222222222222222222222222222");
    expect(baseRun.state.greenAt).toBeUndefined();
    expect(baseRun.state.clusterLoad.get("gpu-a")).toEqual({ running: 1, queued: 2, open: true });
    expect(facts).toEqual([{ fact: "jobs", running: 1, queued: 2 }]);
    expect(wakes).toBeGreaterThanOrEqual(2);

    // 2) Below hard floor halts immediately with fatal_env.
    await runHealthCheck(baseRun as never, last as never, {
      softFreeBytes: 5_000,
      hardFreeBytes: 1_000,
      freeBytesOf: () => 500,
    });
    expect(baseRun.state.halt).toBe("fatal_env");
    expect(baseRun.state.fatalError).toContain("low disk space");
  });

  it("B1: zero-mutation git merge-tree detects conflicts and injects MERGE DRIFT into Simplify before Optimize/Verify", async () => {
    const dir = tempDir("spur-drift-");
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "dev");
    for (const [key, value] of [["user.name", "t"], ["user.email", "t@t"]] as const) git("config", key, value);
    writeFileSync(join(dir, "shared.txt"), "base\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("checkout", "-q", "-b", "spur/df-mp2");
    writeFileSync(join(dir, "shared.txt"), "branch-change\n");
    git("commit", "-am", "branch");
    git("checkout", "-q", "dev");
    writeFileSync(join(dir, "shared.txt"), "dev-change\n");
    git("commit", "-am", "dev");

    const repo = repository(dir);
    expect(await repo.wouldConflict!("dev", "spur/df-mp2")).toEqual(["shared.txt"]);
    // Working tree must remain completely untouched.
    expect(git("status", "--porcelain")).toBe("");

    const run = await runSpur({ target_branch: "dev", optimize_rounds: 0, max_waves: 1 }, happy(), { repository: repo });
    const simp = run.calls.find((c) => c.label === "simplify-df-mp2");
    expect(simp?.prompt).toContain("MERGE DRIFT: spur/df-mp2 already conflicts with dev in shared.txt");
  });

  it("B2: non-trunk restarts re-verify instead of blind-merging when target branch moved since verification", async () => {
    const dir = tempDir("spur-b2-");
    let targetSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const repo: Repository = {
      ...NO_GIT,
      head: async (name) => (name === "dev" ? targetSha : "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    };
    const first = Journal.open("one", { dir });
    const abort = new AbortController();
    const base = happy({
      deliver: () => {
        abort.abort("restart");
        throw new Error("aborted");
      },
    });
    await expect(runSpur({ target_branch: "dev", optimize_rounds: 0, max_waves: 1 }, base, { journal: first, repository: repo, signal: abort.signal })).rejects.toBe("restart");
    expect(first.past().verified["df-mp2"]?.targetHead).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    first.close();

    // Target branch advanced while run was stopped: non-trunk carryOn must NOT jump straight to mergeQueue.
    targetSha = "cccccccccccccccccccccccccccccccccccccccc";
    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runSpur({ target_branch: "dev", optimize_rounds: 0, max_waves: 1 }, happy(), { journal: second, repository: repo });
    second.close();
    expect(rest.value.landed).toEqual(["df-mp2"]);
    // Because target moved, it fell back through replay/verify check rather than bypassing directly into mergeQueue.
    expect(rest.labels.filter((l) => l.includes("deliver"))).toHaveLength(1);
  });
});

describe("Dynamic dependency graph and external card prerequisite sync", () => {
  it("DepGraph tracks transitive dependencies, prioritizes prerequisites, and rejects cycles", () => {
    const g = new DepGraph();
    expect(g.add("c", ["b"])).toEqual({ added: ["b"], cycles: [] });
    expect(g.add("b", ["a"])).toEqual({ added: ["a"], cycles: [] });
    // Cycle a -> c would create a -> c -> b -> a: rejected cleanly.
    expect(g.add("a", ["c"])).toEqual({ added: [], cycles: ["c"] });
    expect(g.allPrereqs("c")).toEqual(["b", "a"]);
    expect(g.allDependents("a")).toEqual(["b", "c"]);
    const done = new Set<string>();
    expect(g.priority("a", done)).toBe(2);
    expect(g.priority("b", done)).toBe(1);
    expect(g.priority("c", done)).toBe(0);
    expect(g.unresolved("b", new Set(["a"]))).toEqual([]);
    expect(g.snapshot()).toEqual({ c: ["b"], b: ["a"] });
  });

  it("adds prerequisites discovered during Research to the internal dependency graph, updates GitHub & Plane cards with card refs, and unparks automatically once merged", async () => {
    for (const [kind, makeHub] of [["github", fakeGitHub], ["plane", fakePlane]] as const) {
      const hub = makeHub();
      const backlog = await hub.join("ann", "m1");
      // Pre-create two human-written cards with no dependencies declared yet.
      const firstCard = hub.write("DF-MP2 energy", "Implement DF-MP2 energy");
      const secondCard = hub.write("DF-MP2 gradient", "Implement DF-MP2 analytical gradient");
      const firstSlug = kind === "github" ? `issue-${(firstCard as { number: number }).number}` : `atv-${(firstCard as { sequence_id: number }).sequence_id}`;
      const secondSlug = kind === "github" ? `issue-${(secondCard as { number: number }).number}` : `atv-${(secondCard as { sequence_id: number }).sequence_id}`;
      const firstRef = kind === "github" ? `#${(firstCard as { number: number }).number}` : `ATV-${(firstCard as { sequence_id: number }).sequence_id}`;

      const implOrder: string[] = [];
      let secondResearched = 0;
      const run = await runSpur(
        { optimize_rounds: 0, max_waves: 1, agents: 2 },
        happy({
          census: () => ({ gaps_remaining: 0, items: [], summary: "" }),
          research: (prompt) => {
            if (prompt.includes(`RESEARCH ${secondSlug} `) && secondResearched++ === 0) {
              return { status: "ok", algorithm: "grad", oracle_files: "grad.py", plan: "needs energy first", touches: ["grad.cpp"], waits_for: [firstSlug] };
            }
            return { status: "ok", algorithm: "e", oracle_files: "e.py", plan: "p", touches: ["e.cpp"] };
          },
          impl: (prompt) => {
            const slug = /IMPLEMENT (\S+) /.exec(prompt)![1]!;
            implOrder.push(slug);
            return { status: "green", summary: "", worktree_path: `/w/${slug}`, branch: `spur/${slug}` };
          },
          deliver: (prompt) => ({ status: "ok", summary: "", merged: [...prompt.matchAll(/"slug":"([^"]+)"/g)].map(([, s]) => s!), failed: [] }),
        }),
        { backlog },
      );

      // Prerequisite `firstSlug` must be implemented and merged before `secondSlug`.
      expect(implOrder).toEqual([firstSlug, secondSlug]);
      expect(run.value.landed).toEqual([firstSlug, secondSlug]);
      expect(run.facts.deps?.[secondSlug]).toEqual([firstSlug]);
      expect((run.value as unknown as { dependencies?: Record<string, string[]> }).dependencies).toEqual({ [secondSlug]: [firstSlug] });

      // Verify external card details on GitHub / Plane explicitly name the prerequisite + its tracker ref AND preserve human prose.
      if (kind === "github") {
        const issue = (hub as ReturnType<typeof fakeGitHub>).issues[1]!;
        expect(issue.body).toContain("Implement DF-MP2 analytical gradient");
        expect(issue.body).toContain(`**Depends on**: ${firstSlug} (${firstRef})`);
        expect(issue.body).toContain(`"after":["${firstSlug}"]`);
      } else {
        const work = (hub as ReturnType<typeof fakePlane>).work[1]!;
        expect(work.description_html).toContain("Implement DF-MP2 analytical gradient");
        expect(work.description_html).toContain(`<strong>Depends on</strong>: ${firstSlug} (${firstRef})`);
        expect(work.description_html).toContain(`"after":["${firstSlug}"]`);
      }
      expect(hub.comments().some((c) => c.includes(`Depends on prerequisite(s): ${firstSlug}`))).toBe(true);
    }
  });

  it("CI failure classifier routes static/semantic/env/infra cleanly and applies Rule of Two for pre-commit evolution", () => {
    expect(classifyCiFailure("test / workflows", "workflow-policy: unpinned action")).toBe("static");
    expect(classifyCiFailure("test / check", "TS2322: Type string is not assignable")).toBe("static");
    expect(classifyCiFailure("test / check", "AssertionError: expected 1 to be 2")).toBe("semantic");
    expect(classifyCiFailure("test / browser", "playwright: chromium failed to launch")).toBe("env");
    expect(classifyCiFailure("test / check", "The hosted runner lost communication · HTTP 502")).toBe("infra");

    const diags = diagnoseCiChecks([
      { name: "test / lint", conclusion: "failure", log: "rslint error: unused var" },
      { name: "test / unit", conclusion: "failure", log: "AssertionError: bad sum" },
      { name: "test / ok", conclusion: "success", log: "" },
    ]);
    expect(diags).toHaveLength(2);
    expect(diags[0]!.action).toBe("fix_and_consider_precommit");
    expect(diags[1]!.action).toBe("repair_code");
    // Rule of Two: only recurring (>=2) static failures are promoted to pre-commit.
    expect(shouldProposePreCommitRule(diags[0]!, 1)).toBe(false);
    expect(shouldProposePreCommitRule(diags[0]!, 2)).toBe(true);
    expect(shouldProposePreCommitRule(diags[1]!, 5)).toBe(false);
  });

  it("P0-1: reconciled branch updates verified_commit so movedOn() accepts the new commit and lands it", async () => {
    let reconciled = 0;
    const w = world(
      { a: { list: "one\ntwo\n" }, b: { list: "one\nthree\n" } },
      {
        "verify-": (tree) => {
          const sha = execFileSync("git", ["-C", tree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
          return {
            status: "green",
            summary: "ok",
            test_commands: "ok",
            head_sha: sha,
            oracle_threads: 1,
            backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 0.5, threads: 1 }],
            t_oracle_s: 1.0,
            evidence: [{ backend: "cpu", entry_point: "run", public: true, command: "run", state: "ok", path: "/ev/ok" }],
            negative_control: { command: "test", broke: "x", failed: true },
          };
        },
        "merge-": (tree) => {
          reconciled += 1;
          try {
            w.at(tree, "merge", "dev");
          } catch {
            w.commit(tree.at(-1)!, { list: "one\ntwo\nthree\n" }, "merge dev");
          }
          return { status: "green", summary: "merged", rerun: "quick", why: "resolved list conflict" };
        },
      },
    );
    const run = await w.run({ agents: 2, merge_batch: 2, max_item_attempts: 1 });
    expect(reconciled).toBeGreaterThanOrEqual(1);
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.value.blocked).toEqual([]);
  });

  it("P0-3: agent-merge mode (--after-steps) drains cleanly without deadlocking on mergeDone()", async () => {
    const implEntered = Promise.withResolvers<void>();
    const releaseImpl = Promise.withResolvers<void>();
    const abort = new AbortController();
    const ending = new AbortController();

    const base = happy(
      {
        census: () => ({
          gaps_remaining: 0,
          summary: "",
          items: [
            { slug: "item-a", kind: "capability", title: "A", acceptance: "ok" },
            { slug: "item-b", kind: "capability", title: "B", acceptance: "ok" },
          ],
        }),
        impl: async (prompt) => {
          const slug = /IMPLEMENT (\S+) /.exec(prompt)![1]!;
          if (slug === "item-a") {
            implEntered.resolve();
            await releaseImpl.promise;
          }
          return { status: "green", summary: "", worktree_path: `/w/${slug}`, branch: `spur/${slug}` };
        },
      },
    );

    const pending = runSpur(
      { optimize_rounds: 0, max_waves: 1, agents: 1 },
      base,
      { signal: abort.signal, ending: ending.signal, cancel: (reason) => abort.abort(reason) },
    );
    await implEntered.promise;
    ending.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(abort.signal.aborted).toBe(false);
    releaseImpl.resolve();
    await expect(pending).rejects.toBe("ended after its steps");
  });

  it("P0-4 & P1-4: Research-parked OWNER items get decided cleanly without fake Retry, and blocked prereqs escalate dependents", async () => {
    let researched = 0;
    const base = happy(
      {
        census: () => ({
          gaps_remaining: 0,
          summary: "",
          items: [
            { slug: "base-item", kind: "capability", title: "Base", acceptance: "ok" },
            { slug: "dep-item", kind: "capability", title: "Dep", acceptance: "ok", after: ["base-item"] },
            { slug: "ask-item", kind: "capability", title: "Ask", acceptance: "ok" },
          ],
        }),
        research: (prompt) => {
          if (prompt.includes("RESEARCH ask-item ") && researched++ === 0) {
            return { status: "ok", algorithm: "a", oracle_files: "f", plan: "need choice", touches: ["x"], waits_for: ["owner"] };
          }
          return { status: "ok", algorithm: "a", oracle_files: "f", plan: "p", touches: ["y"] };
        },
        decide: (prompt) => {
          if (prompt.includes("DECIDE ask-item.")) return { decision: "go_on", text: "use approach B" };
          return { decision: "give_up", text: "prereq blocked" };
        },
        impl: async (prompt) => {
          if (prompt.includes("IMPLEMENT base-item ")) {
            return { status: "red", summary: "cannot build", worktree_path: "/w/base", branch: "spur/base-item" };
          }
          if (prompt.includes("ask-item")) {
            expect(prompt).toContain("IMPLEMENT ask-item");
            expect(prompt).toContain("DECISION: use approach B");
            expect(prompt).not.toContain("branch undefined");
          }
          const slug = /IMPLEMENT (\S+) /.exec(prompt)![1]!;
          return { status: "green", summary: "", worktree_path: `/w/${slug}`, branch: `spur/${slug}` };
        },
        deliver: (prompt) => ({ status: "ok", summary: "", merged: [...prompt.matchAll(/"slug":"([^"]+)"/g)].map(([, s]) => s!), failed: [] }),
      },
    );

    const run = await runSpur({ optimize_rounds: 0, max_waves: 1, max_item_attempts: 1, agents: 2 }, base);
    expect(run.value.landed).toContain("ask-item");
    expect(run.facts.items["dep-item"]?.note ?? run.logs.join("\n")).toContain("prerequisite base-item ended as blocked");
  });
});

describe("Pareto resource brain and log-driven allocation", () => {
  const defaults = { cpus: 16, memoryGib: 64, gpus: 1, timeLimit: 7200 };
  const defaultPoint = { cpus: 16, memory_gib: 64, gpus: 1, time_limit_seconds: 7200 };

  it("parses raw molq status JSON, GNU time metrics, OOM, and GPU idle logs accurately", () => {
    const oom = parseResourceLog(
      {
        task_class: "build",
        cpus: 8,
        memory_gib: 16,
        gpus: 0,
        raw_log_excerpt: JSON.stringify({
          state: "failed",
          failure_reason: "out_of_memory",
          exit_code: 137,
          submitted_at: "2026-12-30T00:00:00Z",
          started_at: "2026-12-30T00:00:45Z",
          ended_at: "2026-12-30T00:02:15Z",
        }),
      },
      { slug: "df-mp2", phase: "Implement", backend: "cpu", cluster: "gpu-a", defaults: defaultPoint },
    );
    expect(oom.outcome).toBe("oom");
    expect(oom.queueS).toBe(45);
    expect(oom.runS).toBe(90);

    const gnu = parseResourceLog(
      {
        task_class: "test",
        cpus: 16,
        memory_gib: 32,
        gpus: 1,
        raw_log_excerpt: "Maximum resident set size (kbytes): 10485760\nPercent of CPU this job got: 18%\ngpu_util=0% watchdog verdict: idle",
      },
      { slug: "df-mp2", phase: "Verify", backend: "cpu", cluster: "gpu-a", defaults: defaultPoint },
    );
    expect(gnu.peakRssGib).toBe(10);
    expect(gnu.cpuUtilPct).toBe(18);
    expect(gnu.gpuUtilPct).toBe(0);
    expect(gnu.outcome).toBe("gpu_idle");
  });

  it("computes the exact Pareto frontier and adapts allocations from OOM, timeout, idle GPUs, low CPU util, and queue congestion", () => {
    const alloc = new ParetoAllocator();

    // 1. Nothing measured: a job gets its share of the machine, as many as work there now or will.
    const free = new Map<string, ClusterStatus>([["c1", { running: 0, queued: 0, open: true, cpus: 120, memoryGib: 240 }]]);
    const cold = (items: number) => alloc.recommend({ slug: "s1", taskClass: "build", backend: "cpu", clusters: ["c1"], clusterLoad: free, items, defaults });
    expect(cold(1)).toMatchObject({ basis: "share", point: { cpus: 120, memory_gib: 240, gpus: 0 } });
    expect(cold(5).point).toMatchObject({ cpus: 24, memory_gib: 48 });

    // 2. OOM at 16 GiB: half of what is left up to the 64 GiB there are is added.
    alloc.ingestStep("s1", "Implement", [{ task_class: "build", backend: "cpu", cluster: "c1", cpus: 8, memory_gib: 16, gpus: 0, exit_code: 137, raw_log_excerpt: "oom-kill" }], defaults);
    const afterOom = alloc.recommend({ slug: "s1", taskClass: "build", backend: "cpu", clusters: ["c1"], defaults });
    expect(afterOom.basis).toBe("oom_recovery");
    expect(afterOom.minMemoryGib).toBe(40);
    expect(afterOom.point.memory_gib).toBeGreaterThanOrEqual(40);

    // 3. A run that says how busy its cores were gives the size at the knee (100 s on one core, 322 core s that divide), and keeps the memory floor.
    alloc.ingestStep("s1", "Implement", [{ task_class: "build", backend: "cpu", cluster: "c1", cpus: 16, memory_gib: 32, gpus: 0, queue_s: 5, run_s: 120, peak_rss_gib: 18, cpu_util_pct: 22, outcome: "ok" }], defaults);
    const downsize = alloc.recommend({ slug: "s1", taskClass: "build", backend: "cpu", clusters: ["c1"], defaults });
    expect(downsize.basis).toBe("scaling");
    expect(downsize.point.cpus).toBe(3);
    expect(downsize.point.memory_gib).toBeGreaterThanOrEqual(40);

    // 4. Pareto frontier retains fast-vs-cheap trade-off and drops dominated wasteful config.
    const fast = { at: "t1", slug: "s2", phase: "Bench", taskClass: "bench" as const, cluster: "c1", requested: { cpus: 8, memory_gib: 16, gpus: 1, time_limit_seconds: 1800 }, queueS: 5, runS: 40, outcome: "ok" as const };
    const cheap = { at: "t2", slug: "s2", phase: "Bench", taskClass: "bench" as const, cluster: "c1", requested: { cpus: 4, memory_gib: 16, gpus: 0, time_limit_seconds: 1800 }, queueS: 2, runS: 90, outcome: "ok" as const };
    const wasteful = { at: "t3", slug: "s2", phase: "Bench", taskClass: "bench" as const, cluster: "c1", requested: { cpus: 16, memory_gib: 64, gpus: 1, time_limit_seconds: 7200 }, queueS: 40, runS: 100, outcome: "ok" as const };
    const front = paretoFrontier([fast, cheap, wasteful]);
    expect(front.map((f) => f.at)).toEqual(["t1", "t2"]);

    // 5. GPU idle sheds GPU for non-GPU task classes; cluster choice avoids bad/slow cluster.
    const alloc2 = new ParetoAllocator();
    alloc2.ingestStep("s3", "Implement", [{ task_class: "test", backend: "cpu", cluster: "gpu-slow", cpus: 8, memory_gib: 16, gpus: 1, run_s: 60, gpu_util_pct: 0, outcome: "gpu_idle" }], defaults);
    expect(alloc2.recommend({ slug: "s3", taskClass: "test", backend: "cpu", defaults }).point.gpus).toBe(0);

    const load = new Map<string, ClusterStatus>([
      ["cluster-a", { running: 2, queued: 1, open: true }],
      ["cluster-b", { running: 2, queued: 1, open: true }],
    ]);
    alloc2.record({ at: "t4", slug: "s4", phase: "Bench", taskClass: "bench", backend: "cuda", cluster: "cluster-a", requested: { cpus: 8, memory_gib: 32, gpus: 1, time_limit_seconds: 3600 }, queueS: 300, runS: 100, outcome: "oom" });
    alloc2.record({ at: "t5", slug: "s4", phase: "Bench", taskClass: "bench", backend: "cuda", cluster: "cluster-b", requested: { cpus: 8, memory_gib: 32, gpus: 1, time_limit_seconds: 3600 }, queueS: 10, runS: 80, outcome: "ok" });
    expect(alloc2.pickBestCluster("s4", "bench", "cuda", ["cluster-a", "cluster-b"], load, new Map())).toBe("cluster-b");
  });

  it("spreads items that begin together over the machines by their size, and keeps each where it began", () => {
    const load = new Map<string, ClusterStatus>([["big", { running: 0, queued: 0, open: true, cpus: 160 }], ["small", { running: 0, queued: 0, open: true, cpus: 80 }]]);
    const alloc = new ParetoAllocator();
    const assigned = new Map<string, string>();
    for (const slug of ["a", "b", "c", "d", "e", "f"]) alloc.pickBestCluster(slug, "build", "cpu", ["big", "small"], load, assigned);
    expect([...assigned.values()].filter((name) => name === "big")).toHaveLength(4);
    const at = assigned.get("a")!;
    const other = at === "big" ? "small" : "big";
    alloc.record({ at: "t", slug: "a", phase: "Verify", taskClass: "verify", backend: "cpu", cluster: at, requested: { cpus: 8, memory_gib: 16, gpus: 0, time_limit_seconds: 600 }, runS: 900, outcome: "failed" });
    alloc.record({ at: "t", slug: "b", phase: "Verify", taskClass: "verify", backend: "cpu", cluster: other, requested: { cpus: 8, memory_gib: 16, gpus: 0, time_limit_seconds: 600 }, runS: 5, outcome: "ok" });
    expect(alloc.pickBestCluster("a", "verify", "cpu", ["big", "small"], load, assigned)).toBe(at);
    load.set(at, { running: 0, queued: 0, open: false });
    expect(alloc.pickBestCluster("a", "verify", "cpu", ["big", "small"], load, assigned)).toBe(other);
  });

  it("works out from wall and CPU time how many cores pay, one that nobody tried included, within the machine's share", () => {
    // Ordinary logs only, and the whole project's: what one item's build said sizes the next one's.
    const report = (slug: string, cpus: number, wall: number, cpu: string) => ({ slug, entry: { task_class: "build" as const, backend: "cpu", cluster: "m", cpus, memory_gib: 24, gpus: 0, exit_code: 0, raw_log_excerpt: `SPUR_USE wall_s=${wall}\n0m0.004s 0m0.002s\n${cpu}` } });
    const recommend = (one: ReturnType<typeof report>, live: Partial<ClusterStatus> = {}, taskClass: "build" | "bench" = "build") => {
      const alloc = new ParetoAllocator();
      alloc.ingestStep(one.slug, "Implement", [{ ...one.entry, task_class: taskClass }], defaults);
      return alloc.recommend({ slug: "another", taskClass, backend: "cpu", clusters: ["m"], clusterLoad: new Map([["m", { running: 0, queued: 0, open: true, cpus: 168, memoryGib: 400, ...live }]]), defaults });
    };
    // 8 cores for 110 s used 810 core seconds: 10 s on one core and 800 that divide, the knee is at 80. Nobody waits: the whole share, the fastest.
    const wide = report("wide", 8, 110, "13m0.000s 0m30.000s");
    expect(recommend(wide)).toMatchObject({ basis: "spare", point: { cluster: "m", cpus: 168, memory_gib: 400 } });
    // Seven jobs are there and two wait: an eighth of 168 cores is left to it, less than would pay.
    expect(recommend(wide, { running: 5, queued: 2 })).toMatchObject({ basis: "scaling", point: { cpus: 21 } });
    // Mostly one core, 100 s, and 100 core seconds that divide: with others waiting it takes one, and its share of the memory all the same.
    const narrow = report("narrow", 8, 113, "3m20.000s 0m0.500s");
    expect(recommend(narrow, { running: 5, queued: 2 }).point).toMatchObject({ cpus: 1, memory_gib: 50 });
    expect(recommend(narrow, { running: 7 }).point.cpus).toBe(21);
    // A job that kept its one core busy asks for more the next time: one core is no dead end.
    expect(recommend(report("full", 1, 7000, "115m0.000s 1m0.000s"), { running: 5, queued: 2 }).point.cpus).toBeGreaterThan(20);
    // A timing takes the threads the project sets for its benchmark: no number of ours stands in its place.
    const words = new ParetoAllocator().promptBlock({ slug: "a", taskClass: "bench", backend: "cpu", defaults });
    expect(words).toContain("cpus=<the threads the project sets for the benchmark>");
    // It holds its place for long: the memory of its threads, not a share of the machine.
    expect(words).toContain("memory_gib=<4 for each of its threads>");
    // A verifier times too.
    const verifier = (taskClass: "verify" | "bench") => new ParetoAllocator().promptBlock({ slug: "a", taskClass, backend: "cpu", defaults, clusters: ["m"], clusterLoad: new Map([["m", { running: 0, queued: 0, open: true, cpus: 168, memoryGib: 400 }]]) });
    expect(verifier("verify")).toContain("Every job with fewer cores than these, a timing too, asks for memory_gib = 3 for each of its threads:");
    // Its tests run beside its timing: on an empty machine they leave room for it, and do not wait until it ends.
    expect(verifier("verify")).toContain("cpus=84, memory_gib=200");
    expect(verifier("bench")).toContain("use cpus=84, memory_gib=200 for them");
    expect(words).toContain("Builds and tests of this step are jobs of their own, never part of a timing: use cpus=16, memory_gib=64");
  });

  it("persists agent resource_logs into Journal and feeds Pareto recommendations across Spur restarts", async () => {
    const dir = tempDir("spur-pareto-");
    const journal1 = Journal.open("run1", { dir });
    let seenSecondPrompt = "";
    const run1 = await runSpur(
      { optimize_rounds: 0, max_waves: 1, max_item_attempts: 1, agents: 1, compute: { clusters: ["cluster-fast", "cluster-busy"], cpus: 16, memory_gib: 64, gpus: 1 } },
      happy({
        census: () => ({ gaps_remaining: 0, summary: "", items: [{ slug: "first-item", kind: "capability", title: "First", acceptance: "ok" }] }),
        impl: () => ({
          status: "green",
          summary: "ok",
          worktree_path: "/w/first",
          branch: "spur/first-item",
          resource_logs: [
            {
              task_class: "build",
              backend: "cpu",
              cluster: "cluster-busy",
              cpus: 16,
              memory_gib: 16,
              gpus: 0,
              raw_log_excerpt: "Out of memory: Killed process (exit 137)",
            },
            {
              task_class: "build",
              backend: "cpu",
              cluster: "cluster-fast",
              cpus: 8,
              memory_gib: 32,
              gpus: 0,
              queue_s: 4,
              run_s: 38,
              peak_rss_gib: 19,
              cpu_util_pct: 78,
              outcome: "ok",
            },
          ],
        }),
        deliver: () => ({ status: "ok", summary: "", merged: ["first-item"], failed: [] }),
      }),
      { journal: journal1, cwd: dir, repository: NO_GIT },
    );
    journal1.close();
    expect(run1.value.landed).toEqual(["first-item"]);
    expect(existsSync(join(dir, ".tack", "spur", "resources.jsonl"))).toBe(true);

    // Next run resuming/carrying journal1 starts with persisted Pareto frontier & OOM floor!
    const journal2 = Journal.open("run2", { dir, from: "run1" });
    expect(journal2.past().resources.length).toBeGreaterThanOrEqual(2);
    await runSpur(
      { optimize_rounds: 0, max_waves: 2, max_item_attempts: 1, agents: 1, compute: { clusters: ["cluster-fast", "cluster-busy"], cpus: 16, memory_gib: 64, gpus: 1 } },
      happy({
        census: () => ({ gaps_remaining: 0, summary: "", items: [{ slug: "next-item", kind: "capability", title: "Next", acceptance: "ok" }] }),
        impl: (prompt) => {
          seenSecondPrompt = prompt;
          return { status: "green", summary: "ok", worktree_path: "/w/next", branch: "spur/next-item" };
        },
        deliver: () => ({ status: "ok", summary: "", merged: ["next-item"], failed: [] }),
      }),
      { journal: journal2, cwd: dir, repository: NO_GIT },
    );
    journal2.close();
    // The journal and the file tell of the same jobs: each counts once.
    expect(new ParetoAllocator(Journal.open("run3", { dir, from: "run1" }).past().resources, { logPath: join(dir, ".tack", "spur", "resources.jsonl") }).all()).toHaveLength(2);
    const again = new ParetoAllocator();
    const entry = { task_class: "build" as const, backend: "cpu", cpus: 4, run_s: 9, cpu_util_pct: 50, note: "first build" };
    expect(again.ingestStep("a", "Implement", [entry], defaults)).toHaveLength(1);
    // The answer of a finished step, given again after a restart.
    expect(again.ingestStep("a", "Implement", [entry], defaults)).toHaveLength(0);
    expect(seenSecondPrompt).toContain("SPUR RESOURCE BRAIN (molq submits; Spur decides)");
    expect(seenSecondPrompt).toContain("cluster=cluster-fast");
    // 78 % of 8 cores busy: more would pay, up to the 16 the run may use. Where 16 GiB ran out, half of what is left to 64 is added.
    expect(seenSecondPrompt).toContain("cpus=16, memory_gib=64, gpus=0");
    expect(seenSecondPrompt).toContain("min_mem=40GiB");
  });
});

describe("Stop policies, live pause/unpause, and cross-version resume", () => {
  it("after_items completes active items through merge, preserves unstarted queue items, and resumes seamlessly", async () => {
    const dir = tempDir("spur-after-items-");
    const journal1 = Journal.open("r-items-1", { dir, appVersion: "0.1.0", cwd: dir });
    let send!: (msg: Message) => string;
    const itemAImpl = Promise.withResolvers<void>();
    const releaseAImpl = Promise.withResolvers<void>();
    const seenLabels: string[] = [];
    const items = [
      { slug: "item-a", kind: "capability" as const, title: "Item A", acceptance: "ok", benchmark: "water" },
      { slug: "item-b", kind: "capability" as const, title: "Item B", acceptance: "ok", benchmark: "water" },
    ];
    const base = happy(
      {
        census: () => ({ gaps_remaining: 0, summary: "", items }),
        deliver: (prompt) => ({ status: "ok", summary: "", merged: items.filter((i) => prompt.includes(`"slug":"${i.slug}"`)).map((i) => i.slug), failed: [] }),
      },
      items,
    );
    const runPromise = runSpur(
      { optimize_rounds: 0, max_waves: 1, max_item_attempts: 1, agents: 1 },
      async (prompt, label) => {
        seenLabels.push(label);
        if (label === "impl-item-a") {
          itemAImpl.resolve();
          await releaseAImpl.promise;
          return { status: "green", summary: "ok", worktree_path: "/w/a", branch: "spur/item-a" };
        }
        return base(prompt, label);
      },
      { journal: journal1, cwd: dir, repository: NO_GIT, receive: (fn) => void (send = fn) },
    );

    await itemAImpl.promise;
    expect(send({ kind: "stop", policy: "after_items" })).toBe("stopping after current items finish");
    releaseAImpl.resolve();
    const res1 = await runPromise;
    journal1.close();

    expect(res1.value.status).toBe("after_items");
    expect(res1.facts.stopPolicy).toBe("after_items");
    expect(res1.value.landed).toEqual(["item-a"]);
    expect(seenLabels.some((l) => l.includes("item-b"))).toBe(false);
    expect(res1.value.unfinished.map((u) => u.slug)).toEqual(["item-b"]);

    // Carry on into a new run (even on a bumped version): item-b picks up immediately.
    const journal2 = Journal.open("r-items-2", { dir, from: "r-items-1", appVersion: "0.2.0", cwd: dir });
    const res2 = await runSpur(
      { optimize_rounds: 0, max_waves: 2, max_item_attempts: 1, agents: 1 },
      base,
      { journal: journal2, cwd: dir, repository: NO_GIT },
    );
    journal2.close();
    expect(res2.value.landed).toEqual(["item-a", "item-b"]);
  });

  it("after_queue drains every queued item without running another census wave", async () => {
    const dir = tempDir("spur-after-queue-");
    let send!: (msg: Message) => string;
    const items = [
      { slug: "q1", kind: "capability" as const, title: "Q1", acceptance: "ok", benchmark: "water" },
      { slug: "q2", kind: "capability" as const, title: "Q2", acceptance: "ok", benchmark: "water" },
    ];
    let censusCount = 0;
    const q1Started = Promise.withResolvers<void>();
    const releaseQ1 = Promise.withResolvers<void>();
    const base = happy(
      {
        deliver: (prompt) => ({ status: "ok", summary: "", merged: items.filter((i) => prompt.includes(`"slug":"${i.slug}"`)).map((i) => i.slug), failed: [] }),
      },
      items,
    );
    const runPromise = runSpur(
      { optimize_rounds: 0, max_waves: 5, max_item_attempts: 1, agents: 1 },
      async (prompt, label) => {
        if (label.startsWith("census")) {
          censusCount += 1;
          return { gaps_remaining: 3, summary: "", items };
        }
        if (label === "impl-q1") {
          q1Started.resolve();
          await releaseQ1.promise;
          return { status: "green", summary: "ok", worktree_path: "/w/q1", branch: "spur/q1" };
        }
        if (label === "impl-q2") return { status: "green", summary: "ok", worktree_path: "/w/q2", branch: "spur/q2" };
        return base(prompt, label);
      },
      { journal: Journal.open("r-queue", { dir }), cwd: dir, repository: NO_GIT, receive: (fn) => void (send = fn) },
    );

    await q1Started.promise;
    expect(send({ kind: "stop", policy: "after_queue" })).toBe("stopping after queued items finish");
    releaseQ1.resolve();
    const res = await runPromise;

    expect(res.value.status).toBe("after_queue");
    expect(censusCount).toBe(1);
    expect(res.value.landed.sort()).toEqual(["q1", "q2"]);
  });

  it("pause freezes new step launches & dispatches without failing in-flight steps, and unpause continues cleanly", async () => {
    const dir = tempDir("spur-pause-");
    let send!: (msg: Message) => string;
    const items = [
      { slug: "p1", kind: "capability" as const, title: "P1", acceptance: "ok", benchmark: "water" },
      { slug: "p2", kind: "capability" as const, title: "P2", acceptance: "ok", benchmark: "water" },
    ];
    const p1ImplStarted = Promise.withResolvers<void>();
    const releaseP1Impl = Promise.withResolvers<void>();
    const verifyCalled = { count: 0 };
    const base = happy(
      {
        census: () => ({ gaps_remaining: 0, summary: "", items }),
        deliver: (prompt) => ({ status: "ok", summary: "", merged: items.filter((i) => prompt.includes(`"slug":"${i.slug}"`)).map((i) => i.slug), failed: [] }),
      },
      items,
    );
    const runPromise = runSpur(
      { optimize_rounds: 0, max_waves: 1, max_item_attempts: 1, agents: 1 },
      async (prompt, label) => {
        if (label === "impl-p1") {
          p1ImplStarted.resolve();
          await releaseP1Impl.promise;
          return { status: "green", summary: "ok", worktree_path: "/w/p1", branch: "spur/p1" };
        }
        if (label.startsWith("verify-")) verifyCalled.count += 1;
        return base(prompt, label);
      },
      { journal: Journal.open("r-pause", { dir }), cwd: dir, repository: NO_GIT, receive: (fn) => void (send = fn) },
    );

    await p1ImplStarted.promise;
    expect(send({ kind: "pause", mode: "after_steps" })).toBe("paused (after_steps)");
    releaseP1Impl.resolve();
    // Give loop several event-loop turns while paused: verify-p1 must stay parked before taking a step.
    await new Promise((r) => setTimeout(r, 40));
    expect(verifyCalled.count).toBe(0);

    expect(send({ kind: "unpause" })).toBe("resumed");
    const res = await runPromise;
    expect(res.facts.paused).toBe(false);
    expect(verifyCalled.count).toBe(2);
    expect(res.value.landed.sort()).toEqual(["p1", "p2"]);
  });

  it("cross-version restart drops incompatible worker thread resumes, falls back cleanly when board.json is absent, and extends waves", async () => {
    const dir = tempDir("spur-upgrade-");
    const j1 = Journal.open("old-v1", {
      dir,
      appVersion: "0.1.0",
      cwd: "/repo/old",
      provider: "codex",
      sessionId: "legacy-session",
      args: { target: "lib", max_waves: 1, compute: { gpu_budget: 0 } },
    });
    j1.write({ e: "answer", key: "x/0/research-x", value: { status: "ok" } });
    j1.write({ e: "begin", key: "x/0/impl-x" });
    j1.write({ e: "agent", key: "x/0/impl-x", worker: { child: "stale-thread-99", engine: "codex" } });
    j1.write({ e: "stop_policy", policy: "after_items" });
    j1.close();

    // Upgrading @tack/spur 0.1.0 -> 0.2.0: cached answers & cutOff branch state survive, stale thread handles are cleared.
    const j2 = Journal.open("new-v2", { dir, from: "old-v1", appVersion: "0.2.0", cwd: "/repo/old", provider: "codex", sessionId: "legacy-session" });
    expect(j2.past().versionUpgrade).toEqual({ from: "0.1.0", to: "0.2.0" });
    expect(j2.answer("x/0/research-x")).toBeDefined();
    expect(j2.cutOff("x/0/impl-x")).toBe(true);
    expect(j2.hasWorker("x/0/impl-x")).toBe(false);
    expect(j2.cutOffWorker("x/0/impl-x")).toBeUndefined();
    j2.close();

    expect(readJournalMeta(dir, "old-v1")).toMatchObject({
      appVersion: "0.1.0",
      cwd: "/repo/old",
      provider: "codex",
      sessionId: "legacy-session",
      stopPolicy: "after_items",
    });

    // Empty board (e.g. wiped/pruned during upgrade) + missing legacy session still resumes via journal fallback + openFallback + moreWaves!
    const emptyBoard = new RunBoard(undefined, undefined, { load: () => [], save: () => undefined });
    const started: Record<string, unknown>[] = [];
    const resumed = await resumeRun(
      emptyBoard,
      { run: (req: Record<string, unknown>) => (started.push(req), { runId: "v2-run", result: Promise.resolve() }) } as never,
      async () => {
        throw new Error("legacy session storage removed after upgrade");
      },
      "old-v1",
      { moreWaves: 2 },
      {
        journals: dir,
        fallbackProvider: "codex",
        openFallback: async (cwd) => ({ agent: { id: "fresh-agent", cwd } as never, sessionId: "fresh-session" }),
      },
    );
    expect(resumed).toMatchObject({ runId: "v2-run", sessionId: "fresh-session" });
    expect(started[0]).toMatchObject({
      resume: "old-v1",
      provider: "codex",
      args: { target: "lib", max_waves: 3 },
    });

    // A second boardless resume against the same journal is blocked by the persisted resumed_as sentinel.
    await expect(
      resumeRun(
        emptyBoard,
        { run: () => ({ runId: "v2-dup", result: Promise.resolve() }) } as never,
        async () => ({}) as never,
        "old-v1",
        {},
        { journals: dir },
      ),
    ).rejects.toThrow("carried on as v2-run: name that one");

    // A run that stopped while paused is NOT treated as interrupted on restart (no surprise auto-resume), yet stays manually resumable.
    Journal.open("paused-1", { dir }).close();
    const pausedStored: RunView = {
      id: "paused-1",
      name: "spur",
      description: "",
      phases: [],
      status: "running",
      paused: true,
      pauseMode: "after_steps",
      agents: [{ seq: 1, label: "w", childId: "c1", outcome: "running", startedAt: "t" }],
      lines: [],
      startedAt: "t",
      saved: { provider: "codex", sessionId: "s1", cwd: "/w", args: { target: "t" } },
    };
    const reloaded = new RunBoard(undefined, undefined, { load: () => [structuredClone(pausedStored)], save: () => undefined });
    expect(reloaded.interrupted).toEqual([]);
    expect(reloaded.get("paused-1")).toMatchObject({ status: "cancelled", paused: true });
    expect(resumable(reloaded, reloaded.get("paused-1")!, dir)).toBe(true);
  });

  it("RunBoard & HTTP API expose live pause, unpause, stop policies, and completed-by-policy resumable flag", async () => {
    const dir = tempDir("spur-web-ctrl-");
    Journal.open("done-after-items", { dir }).close();
    const endedView: RunView = {
      id: "done-after-items",
      name: "spur",
      description: "",
      phases: [],
      status: "completed",
      stopPolicy: "after_items",
      value: { status: "after_items", unfinished: [{ slug: "todo-1", branch: null, attempt: 0, why: "not started" }] },
      agents: [],
      lines: [],
      startedAt: "t",
      saved: { provider: "codex", sessionId: "s1", cwd: "/w", args: { target: "t" } },
    };
    const board = new RunBoard(undefined, undefined, { load: () => [endedView], save: () => undefined });
    expect(resumable(board, endedView, dir)).toBe(true);

    const events = new EventEmitter();
    board.listen(events as never);
    const messages: Message[] = [];
    let ended = false;
    events.emit("workflow/start", { id: "live-1", meta: LOOP });
    board.adopt("live-1", { provider: "codex", sessionId: "s1", cwd: "/w" }, { cancel: () => undefined, end: () => void (ended = true), tell: (m) => (messages.push(m), `ok:${m.kind}`) });
    events.emit("workflow/fact", { id: "live-1", meta: LOOP }, { fact: "control", paused: true, pauseMode: "after_steps" });
    expect(board.get("live-1")!.paused).toBe(true);

    const req = (body: unknown) =>
      spurRequest({ workflows: { board, run: () => ({ runId: "n", result: Promise.resolve() }) } as never, config: { provider: "codex", maxResultChars: 1000, persist: false, resumeOnStart: false }, get: () => undefined }, new Request("http://h/api/tack/spur", { method: "POST", body: JSON.stringify(body) }));

    expect((await req({ action: "pause", run: "live-1", mode: "bogus" })).status).toBe(400);
    expect((await req({ action: "pause", run: "live-1", mode: "after_steps" })).status).toBe(200);
    expect((await req({ action: "unpause", run: "live-1" })).status).toBe(200);
    expect((await req({ action: "stop", run: "live-1", policy: "after_items" })).status).toBe(200);
    expect((await req({ action: "stop", run: "live-1", policy: "bad" })).status).toBe(400);
    expect(messages).toEqual([
      { kind: "pause", mode: "after_steps" },
      { kind: "unpause" },
      { kind: "stop", policy: "after_items" },
    ]);
    expect(ended).toBe(false);
  });

  it("gives the project's own check the size its earlier logs point to, and learns from what it prints", async () => {
    const w = world({ a: { left: "1\n" } });
    const asked: string[] = [];
    const told: { kind: string; cpus: number; output: string }[] = [];
    const its = trunkOf(w.dir, { check: 'echo "asked for $TACK_CPUS cores, $TACK_MEMORY_GIB GiB"; echo "SPUR_USE wall_s=10"; exit 1', suites: ["true"] }, {
      target: "dev", prefix: "spur/",
      sizes: { ask: (kind) => (asked.push(kind), { cpus: 7, memory_gib: 21, gpus: 0, time_limit_seconds: 60 }), tell: (kind, _name, point, output) => void told.push({ kind, cpus: point.cpus, output }) },
    }, new AbortController().signal);
    expect((await its.check(w.dir)).ok).toBe(false);
    expect(asked).toEqual(["build"]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: "build", cpus: 7 });
    expect(told[0]!.output).toContain("asked for 7 cores, 21 GiB");
  });

  it("sizes the very first jobs by the machine molq describes, shared among the items at work", async () => {
    const prompts: string[] = [];
    const items = ["one", "two"].map((slug) => ({ slug, kind: "capability", title: slug, acceptance: "ok" }));
    await runSpur(
      { optimize_rounds: 0, max_waves: 1, agents: 4, backends: ["cpu"], compute: { clusters: ["m"] } },
      happy({
        census: () => ({ gaps_remaining: 0, summary: "", items }),
        impl: (prompt) => (prompts.push(prompt), { status: "green", summary: "", worktree_path: "/w/x", branch: "spur/x" }),
      }),
      { clusterLoad: async () => ({ m: { running: 0, queued: 0, open: true, cpus: 90, memoryGib: 180 } }) },
    );
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) expect(prompt).toMatch(/use \[cluster=m, cpus=45, memory_gib=90,/);
  });
});
