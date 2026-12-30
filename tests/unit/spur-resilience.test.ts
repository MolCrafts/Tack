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
import { Evaluator } from "../../packages/spur/src/benchmark/execute.ts";
import { SeriesEvents } from "../../packages/spur/src/core/engine.ts";
import { classifyCiFailure, diagnoseCiChecks, shouldProposePreCommitRule } from "../../packages/spur/src/loop/ci.ts";
import { classifyError, FatalRunError } from "../../packages/spur/src/loop/errors.ts";
import { DepGraph } from "../../packages/spur/src/loop/deps.ts";
import { repository, type Repository } from "../../packages/spur/src/loop/git.ts";
import { runHealthCheck } from "../../packages/spur/src/loop/health.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { LOOP } from "../../packages/spur/src/loop/meta.ts";
import { runPreflight } from "../../packages/spur/src/loop/preflight.ts";
import { type ClusterStatus, nextSize, pickCluster } from "../../packages/spur/src/loop/throttle.ts";
import { carryOn } from "../../packages/spur/src/resume.ts";
import { RunBoard, type RunView } from "../../packages/spur/src/runs.ts";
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
  it("F4: preflight fails fast on missing target branch or unfinished git merge with 0 agent calls", async () => {
    const dir = tempDir("spur-preflight-");
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "dev");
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

  it("P0-4 & P1-4: receive() cleanly unparks Research-parked OWNER items without fake Retry, and blocked prereqs escalate dependents", async () => {
    let send!: (msg: { kind: "answer"; slug: string; text: string }) => string;
    const askAnswered = Promise.withResolvers<void>();
    const askParked = Promise.withResolvers<void>();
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
            queueMicrotask(() => askParked.resolve());
            return { status: "ok", algorithm: "a", oracle_files: "f", plan: "need choice", touches: ["x"], waits_for: ["owner"] };
          }
          return { status: "ok", algorithm: "a", oracle_files: "f", plan: "p", touches: ["y"] };
        },
        impl: async (prompt) => {
          if (prompt.includes("IMPLEMENT base-item ")) {
            await askAnswered.promise;
            return { status: "red", summary: "cannot build", worktree_path: "/w/base", branch: "spur/base-item" };
          }
          // P0-4 regression check: ask-item must start cleanly with IMPLEMENT + DECISION, NEVER `CONTINUE ... branch undefined`!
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

    const pending = runSpur({ optimize_rounds: 0, max_waves: 1, max_item_attempts: 1, agents: 2 }, base, {
      receive: (fn) => {
        send = fn as typeof send;
      },
    });
    await askParked.promise;
    await new Promise((r) => setTimeout(r, 15));
    expect(send({ kind: "answer", slug: "ask-item", text: "use approach B" })).toBe("ask-item goes on");
    askAnswered.resolve();
    const run = await pending;
    expect(run.value.landed).toContain("ask-item");
    // P1-4: dep-item was escalated to OWNER (`asks: true`) when base-item became blocked instead of staying silently stranded.
    expect(run.facts.items["dep-item"]?.asks).toBe(true);
    expect(run.facts.items["dep-item"]?.note).toContain("prerequisite base-item ended as blocked");
  });
});
