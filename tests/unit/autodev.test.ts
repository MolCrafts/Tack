/**
 * The autodev workflow's control flow, run as the engine runs it (prelude +
 * body in an async function) with every agent stubbed: which steps run, which
 * gates pass, and what the run returns.
 */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { findWorkflow, PRELUDE } from "../../packages/autodev/src/index.ts";

type Reply = (prompt: string, label: string) => unknown;

async function runAutodev(args: Record<string, unknown>, reply: Reply) {
  const workflow = findWorkflow(mkdtempSync(`${tmpdir()}/autodev-`), "autodev");
  const calls: { label: string; prompt: string; opts: Record<string, unknown> }[] = [];
  const logs: string[] = [];
  const agent = async (prompt: string, opts: Record<string, unknown>) => {
    calls.push({ label: String(opts.label), prompt, opts });
    return reply(prompt, String(opts.label));
  };
  const pipeline = async (items: unknown[], ...stages: ((prev: unknown, item: unknown, index: number) => Promise<unknown>)[]) =>
    Promise.all(
      items.map(async (item, index) => {
        let prev: unknown = item;
        try {
          for (const stage of stages) prev = await stage(prev, item, index);
          return prev;
        } catch {
          return null;
        }
      }),
    );
  const body = new Function("args", "hook", "phase", "log", "pipeline", `return (async () => { const globalThis = { agent: hook }; ${PRELUDE}${workflow.body}\n})()`);
  const value = await body(args, agent, () => undefined, (line: string) => logs.push(line), pipeline);
  return { value, calls, logs, labels: calls.map((c) => c.label) };
}

const ITEM = { slug: "df-mp2", kind: "capability", title: "DF-MP2", acceptance: "E within 1e-8", benchmark: "water" };

function happy(overrides: Record<string, (prompt: string) => unknown> = {}, census = [ITEM]): Reply {
  let waves = 0;
  return (prompt, label) => {
    const key = Object.keys(overrides).find((prefix) => label.startsWith(prefix));
    if (key) return overrides[key]!(prompt);
    if (label === "bootstrap")
      return {
        status: "ok", summary: "", branch: "dev", cluster: "lavas-gpu", image: "harbor.will/x/cuda@sha256:" + "a".repeat(64),
        backends: [{ name: "cpu", toolchain: true, device: true }, { name: "cuda", toolchain: true, device: false, remote: true }],
      };
    if (label.startsWith("census")) return { gaps_remaining: waves++ === 0 ? 1 : 0, items: waves === 1 ? census : [], summary: "" };
    if (label.startsWith("research")) return { status: "ok", algorithm: "DF", oracle_files: "pyscf/mp/dfmp2.py", plan: "p" };
    if (label.startsWith("impl")) return { status: "green", summary: "", worktree_path: "/w/df", branch: "autodev/df-mp2" };
    if (label.startsWith("port") || label.startsWith("simplify") || label.startsWith("revert")) return { status: "green", summary: "" };
    if (label.startsWith("verify"))
      return {
        status: "green", summary: "", test_commands: "ctest -R dfmp2", t_oracle_s: 8,
        backends: [
          { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 4 },
          { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 1 },
        ],
      };
    if (label.startsWith("optimize")) return { status: "green", summary: "", committed: true, commit: "abc", accuracy_ok: true, t_before_s: 4, t_after_s: 3, backend: "cpu" };
    if (label.startsWith("deliver")) return { status: "ok", summary: "", merged: ["df-mp2"], failed: [] };
    return { status: "ok", summary: "" };
  };
}

describe("autodev workflow", () => {
  it("keeps all compute off this host by default, CPU included; compute.local lets a local device run", async () => {
    const remote = await runAutodev({ target: "Atomiverse", oracle: "PySCF", optimize_rounds: 0 }, happy());
    const boot = remote.calls.find((c) => c.label === "bootstrap")!;
    expect(boot.prompt).toContain("NO LOCAL COMPUTE");
    expect(boot.prompt).toContain("inside ONE Tack compute smoke job (not on this host)");
    expect(boot.prompt).not.toContain("whether a device is present (nvidia-smi");
    const port = remote.calls.find((c) => c.label === "port-df-mp2-cuda")!;
    expect(port.prompt).toContain("never on this host");
    expect(port.prompt).toContain("never report a backend blocked because the docs name different hardware");
    expect(port.prompt).not.toContain("compile locally");
    expect(remote.value).toMatchObject({ backends: [{ name: "cpu", where: "remote" }, { name: "cuda", where: "remote" }] });

    const local = await runAutodev({ target: "Atomiverse", oracle: "PySCF", optimize_rounds: 0, compute: { local: true } }, happy());
    expect(local.calls.find((c) => c.label === "bootstrap")!.prompt).not.toContain("NO LOCAL COMPUTE");
    expect(local.value).toMatchObject({ backends: [{ name: "cpu", where: "local" }, { name: "cuda", where: "remote" }] });
  });

  it("takes a gap through every stage, ports to a remote GPU backend through Tack compute, merges and stops when no gaps remain", async () => {
    const run = await runAutodev({ target: "Atomiverse", oracle: "PySCF", optimize_rounds: 1 }, happy());
    expect(run.labels).toEqual([
      "bootstrap", "census-w1", "research-df-mp2", "impl-df-mp2", "port-df-mp2-cuda", "verify-df-mp2", "optimize-df-mp2-1", "simplify-df-mp2",
      "deliver-w1", "cleanup-w1", "ledger-w1", "census-w2",
    ]);
    expect(run.value).toMatchObject({ status: "no_gaps", landed: ["df-mp2"], blocked: [], backends: [{ name: "cpu", where: "remote" }, { name: "cuda", where: "remote" }], compute: { image: "harbor.will/x/cuda@sha256:" + "a".repeat(64) } });
    const port = run.calls.find((c) => c.label === "port-df-mp2-cuda")!;
    // Every job goes through Tack compute (molq behind it), recorded in the run's session; workers never call molq.
    expect(port.prompt).toContain("tack compute submit --label autodev-");
    expect(port.prompt).toContain("--gpus 1");
    expect(port.prompt).toContain("never call molq directly");
    // molq runs the command in its own job directory: run.sh comes in through a mount, results go back from .molq/jobs/<run_id>.
    expect(port.prompt).toContain("--mount <run directory>:/job --json -- bash /job/run.sh");
    expect(port.prompt).toContain(".molq/jobs/<ref.run_id from job.json>/");
    expect(port.prompt).toContain("--exclude '/build*/'");
    expect(port.prompt).toContain("REMOTE BACKENDS (Tack compute, image harbor.will/x/cuda@sha256:");
    expect(run.calls.find((c) => c.label === "research-df-mp2")!.prompt).toContain("READ-ONLY");
    expect(run.calls.find((c) => c.label === "research-df-mp2")!.prompt).toContain("design it yourself");
    expect(run.calls.find((c) => c.label === "research-df-mp2")!.prompt).toContain("fixes the observable and the tolerance, not the method");
    expect(run.calls.find((c) => c.label === "impl-df-mp2")!.prompt).toContain("ISOLATION");
    expect(run.calls.find((c) => c.label === "cleanup-w1")!.prompt).toContain("tack compute cancel <id>");
  });

  it("reverts an optimize round that is not fast enough, and blocks an item whose GPU path is off", async () => {
    const slow = await runAutodev(
      { optimize_rounds: 1 },
      happy({ optimize: () => ({ status: "green", summary: "", committed: true, commit: "c1", accuracy_ok: true, t_before_s: 4, t_after_s: 3.99, backend: "cpu" }) }),
    );
    expect(slow.labels).toContain("revert-df-mp2-1");
    expect(slow.value).toMatchObject({ landed: ["df-mp2"] });

    const wrong = await runAutodev(
      { optimize_rounds: 1, max_waves: 1, max_item_attempts: 1 },
      happy({
        verify: () => ({
          status: "green", summary: "", test_commands: "t", t_oracle_s: 2,
          backends: [
            { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 4 },
            { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: false, max_error: "3e-5", t_s: 1 },
          ],
        }),
      }),
    );
    expect(wrong.labels).not.toContain("deliver-w1");
    expect(wrong.labels).not.toContain("optimize-df-mp2-1");
    expect((wrong.value as { blocked: { why: string }[] }).blocked[0]!.why).toBe("accuracy: cuda off by 3e-5");
  });

  it("keeps optimizing a capability item until its CPU beats the oracle, and gates on the final timings", async () => {
    const verify = () => ({
      status: "green", summary: "", test_commands: "t", t_oracle_s: 1,
      backends: [
        { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 2 },
        { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 0.2 },
      ],
    });
    const final = () => ({
      status: "green", summary: "", t_oracle_s: 1,
      backends: [
        { backend: "cpu", built: true, ran: true, t_s: 0.5 },
        { backend: "cuda", built: true, ran: true, t_s: 0.25 },
      ],
    });
    let n = 0;
    const steps = [2, 1.2, 0.5];
    const optimize = () => {
      const r = { status: "green", summary: "", committed: true, commit: `c${n}`, accuracy_ok: true, t_before_s: steps[n], t_after_s: steps[n + 1], backend: "cpu" };
      n += 1;
      return r;
    };
    const won = await runAutodev({ optimize_rounds: 0, max_waves: 1, min_oracle_speedup: 1.5 }, happy({ verify, optimize, simplify: final }));
    expect(won.labels.filter((l) => l.startsWith("optimize-"))).toEqual(["optimize-df-mp2-1", "optimize-df-mp2-2"]);
    expect(won.calls.find((c) => c.label === "optimize-df-mp2-1")!.prompt).toContain("SPEED TARGET: the CPU path must run at least 1.5x faster than");
    expect((won.value as { blocked: unknown[] }).blocked).toEqual([]);
    expect(won.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("ACCEPTANCE: correct is not enough");

    const stuck = await runAutodev({ optimize_rounds: 0, max_waves: 1, min_oracle_speedup: 1.5, max_item_attempts: 1 }, happy({ verify, optimize: () => ({ status: "green", summary: "", committed: false }) }));
    expect(stuck.labels.filter((l) => l.startsWith("optimize-"))).toHaveLength(3);
    expect((stuck.value as { blocked: { why: string }[] }).blocked[0]!.why).toMatch(/cpu 2\.00x slower than oracle/);
  });

  it("sends a GPU path that loses to CPU into Optimize, and tells Implement and Port that speed does not decide status", async () => {
    const verify = () => ({
      status: "green", summary: "", test_commands: "t", t_oracle_s: 8,
      backends: [
        { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 2 },
        { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 4 },
      ],
    });
    let n = 0;
    const steps = [4, 2.5, 1];
    const optimize = () => {
      const r = { status: "green", summary: "", committed: true, commit: `g${n}`, accuracy_ok: true, t_before_s: steps[n], t_after_s: steps[n + 1], backend: "cuda" };
      n += 1;
      return r;
    };
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({ verify, optimize }));
    expect(run.labels.filter((l) => l.startsWith("optimize-"))).toEqual(["optimize-df-mp2-1", "optimize-df-mp2-2"]);
    const first = run.calls.find((c) => c.label === "optimize-df-mp2-1")!.prompt;
    expect(first).toContain("SPEED TARGET: the cuda path must run at least 2x faster than the CPU path and 1.2x faster than the reference implementation named in the project's docs; it is now 2.00x slower than cpu and 2.00x faster than");
    expect(first).not.toContain("SPEED TARGET: the CPU path");
    expect(run.calls.find((c) => c.label === "impl-df-mp2")!.prompt).toContain("speed does not decide status here");
    expect(run.calls.find((c) => c.label === "port-df-mp2-cuda")!.prompt).toContain("being slower than the CPU path is not a failure here");
    expect(run.calls.find((c) => c.label === "port-df-mp2-cuda")!.prompt).toContain("design for the device (an algorithm of its own is allowed), aiming at 2x faster than the CPU path");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("the CPU path decides what is right");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("no step's status depends on speed");
    expect(run.calls.find((c) => c.label === "verify-df-mp2")!.prompt).toContain("slow timings never make it red");
    expect(run.calls.find((c) => c.label === "simplify-df-mp2")!.prompt).toContain("slow timings never make it red");
  });

  it("applies the speed gates: capability CPU significantly faster than the oracle, GPU not slower than CPU", async () => {
    const verify = (cpu: number, cuda: number) => () => ({
      status: "green", summary: "", test_commands: "t", t_oracle_s: 1,
      backends: [
        { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: cpu },
        { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: cuda },
      ],
    });
    const tooSlow = await runAutodev({ min_oracle_speedup: 1.5, max_item_attempts: 1, optimize_rounds: 0, max_waves: 1 }, happy({ verify: verify(20, 5) }));
    expect((tooSlow.value as { blocked: { why: string }[] }).blocked[0]!.why).toMatch(/^speed gate: cpu 20\.00x slower than oracle/);
    const notEnough = await runAutodev({ min_oracle_speedup: 1.5, max_item_attempts: 1, optimize_rounds: 0, max_optimize_rounds: 0, max_waves: 1 }, happy({ verify: verify(0.8, 0.4) }));
    expect((notEnough.value as { blocked: { why: string }[] }).blocked[0]!.why).toMatch(/cpu 1\.25x faster than oracle.*needs cpu 1\.5x, cuda 1\.5x faster than oracle/);
    const fast = await runAutodev({ min_oracle_speedup: 1.5, max_item_attempts: 1, optimize_rounds: 0, max_waves: 1 }, happy({ verify: verify(0.5, 0.25) }));
    expect((fast.value as { blocked: unknown[] }).blocked).toEqual([]);
    expect(fast.logs.join("\n")).toContain("cpu 2.00x faster than oracle, cuda 2.00x faster than cpu");
    const gpuLoses = await runAutodev({ min_oracle_speedup: 1.5, max_item_attempts: 1, optimize_rounds: 0, max_waves: 1 }, happy({ verify: verify(2, 3) }));
    expect((gpuLoses.value as { blocked: { why: string }[] }).blocked[0]!.why).toMatch(/cuda below 2x faster than cpu/);
  });

  it("takes the oracle speedup as numbers, per backend, 1.2x by default", async () => {
    const verify = (cpu: number, cuda: number) => () => ({
      status: "green", summary: "", test_commands: "t", t_oracle_s: 1,
      backends: [
        { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: cpu },
        { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: cuda },
      ],
    });
    const gate = async (args: Record<string, unknown>, cpu: number, cuda: number) => {
      const r = await runAutodev({ optimize_rounds: 0, max_optimize_rounds: 0, max_waves: 1, max_item_attempts: 1, ...args }, happy({ verify: verify(cpu, cuda) }));
      return r.value as { landed: string[]; blocked: { why: string }[] };
    };
    expect((await gate({}, 1 / 1.25, 0.1)).landed).toEqual(["df-mp2"]);
    expect((await gate({}, 1 / 1.1, 0.1)).blocked[0]!.why).toMatch(/needs cpu 1\.2x, cuda 1\.2x faster than oracle/);
    expect((await gate({ min_oracle_speedup: 1 }, 1, 0.5)).landed).toEqual(["df-mp2"]);
    expect((await gate({ min_oracle_speedup: { cpu: 1.2, cuda: 5 } }, 0.5, 0.25)).blocked[0]!.why).toMatch(/cuda 4\.00x faster than oracle \(needs cpu 1\.2x, cuda 5x faster than oracle\)/);
    expect((await gate({ min_oracle_speedup: { cpu: 1.2, cuda: 5 } }, 0.5, 0.1)).landed).toEqual(["df-mp2"]);
    expect((await gate({ min_oracle_speedup: { default: 2 } }, 0.6, 0.1)).landed).toEqual([]);
    expect((await gate({}, 0.5, 0.4)).blocked[0]!.why).toMatch(/cuda 1\.25x faster than cpu: cuda below 2x faster than cpu/);
    expect((await gate({ gpu_min_speedup: 1.2 }, 0.5, 0.4)).landed).toEqual(["df-mp2"]);
    const per = await runAutodev({ min_oracle_speedup: { cpu: 1.2, cuda: 5 }, optimize_rounds: 0, max_waves: 1 }, happy());
    expect(per.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("CPU path runs at least 1.2x faster than");
    expect(per.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("(cuda 5x, others 1.2x)");
  });

  it("continues an unfinished item on its kept branch next wave instead of blocking it, up to max_item_attempts", async () => {
    const census = [ITEM, { ...ITEM, slug: "rpa", title: "RPA" }, { ...ITEM, slug: "gw", title: "GW" }];
    let censusCalls = 0;
    const censusReply = () => ({ gaps_remaining: 3, items: censusCalls++ === 0 ? census : census.slice(1), summary: "" });
    let slowWaves = 0;
    const verify = (prompt: string) => {
      const slow = prompt.includes("df-mp2") && slowWaves++ < 1;
      return {
        status: "green", summary: "", test_commands: "t", t_oracle_s: 1,
        backends: [
          { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: slow ? 2 : 0.5 },
          { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: slow ? 1 : 0.25 },
        ],
      };
    };
    const run = await runAutodev({ optimize_rounds: 0, max_optimize_rounds: 0, max_waves: 2, staff: 2 }, happy({ census: censusReply, verify }));
    expect(run.labels.filter((l) => l.startsWith("research-df-mp2"))).toHaveLength(1);
    expect(run.labels.filter((l) => l.startsWith("impl-df-mp2"))).toHaveLength(2);
    const cont = run.calls.filter((c) => c.label === "impl-df-mp2")[1]!.prompt;
    expect(cont).toContain("CONTINUE df-mp2 (capability), attempt 2: check out the existing branch autodev/df-mp2");
    expect(cont).toContain("The last attempt stopped at: speed gate: cpu 2.00x slower than oracle");
    expect(run.calls.find((c) => c.label === "census-w2")!.prompt).toContain("This wave already continues df-mp2 (branch autodev/df-mp2");
    expect(run.calls.find((c) => c.label === "census-w2")!.prompt).toContain("Pick at most 1 independent items");
    expect(run.calls.find((c) => c.label === "ledger-w1")!.prompt).toContain("under ## in_progress");
    expect(run.calls.find((c) => c.label === "ledger-w1")!.prompt).toContain("the ledger itself is outside the repository and is never committed");
    expect(run.calls.find((c) => c.label === "census-w1")!.prompt).toContain("<repo>/../.tack-autodev-ledgers/");
    expect(run.calls.find((c) => c.label === "census-w1")!.prompt).toContain("commit nothing in this step");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("Never commit run logs, Tack job ids");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("BENCHMARK: every speed number comes from a representative benchmark");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("every optimization must hold on the general path");
    expect(run.labels).not.toContain("research-gw");
    expect(run.calls.find((c) => c.label === "deliver-w2")!.prompt).toContain('"slug":"df-mp2"');
    expect(run.calls.find((c) => c.label === "deliver-w1")!.prompt).not.toContain('"slug":"df-mp2"');
    expect(run.value).toMatchObject({ blocked: [], unfinished: [] });

    const never = await runAutodev(
      { optimize_rounds: 0, max_optimize_rounds: 0, max_waves: 5, max_item_attempts: 2, staff: 1 },
      happy({ census: () => ({ gaps_remaining: 1, items: [ITEM], summary: "" }), verify: () => ({ ...verify("x"), backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 2 }] }) }),
    );
    expect(never.labels.filter((l) => l.startsWith("impl-df-mp2"))).toHaveLength(2);
    expect((never.value as { blocked: { why: string }[] }).blocked[0]!.why).toMatch(/^accuracy: cuda did not build \(gave up after 2 attempts\)$/);
    expect(JSON.parse(JSON.stringify(never.value))).toEqual(never.value);
  });

  it("continues unfinished work from an earlier run that the census returns with continue_branch", async () => {
    const census = [{ ...ITEM, continue_branch: "autodev/df-mp2", continue_why: "SiC deck missing" }];
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({}, census));
    expect(run.calls.find((c) => c.label === "census-w1")!.prompt).toContain("entries under ## in_progress are unfinished work from an earlier run: return them in items first");
    const impl = run.calls.find((c) => c.label === "impl-df-mp2")!.prompt;
    expect(impl).toContain("CONTINUE df-mp2 (capability), attempt 1: check out the existing branch autodev/df-mp2");
    expect(impl).toContain("The last attempt stopped at: SiC deck missing");
    expect(run.value).toMatchObject({ landed: ["df-mp2"] });
  });

  it("adds the configured read-only mounts to every compute job", async () => {
    const run = await runAutodev({ target: "Atomiverse", oracle: "QE", optimize_rounds: 0, compute: { cluster: "lavas", mounts: [{ source: "/mdata/fc", target: "/opt/fc" }] } }, happy());
    expect(run.calls.find((c) => c.label === "port-df-mp2-cuda")!.prompt).toContain("--mount /mdata/fc:/opt/fc --json");
  });

  it("keeps a backend with no device anywhere as build-only, and delivers as a PR labeled for the superagent", async () => {
    const run = await runAutodev(
      { compute: { enabled: false }, deliver: "pr", handoff_label: "tack", optimize_rounds: 0, max_waves: 1 },
      happy({
        bootstrap: () => ({ status: "ok", summary: "", branch: "dev", backends: [{ name: "cpu", toolchain: true, device: true }, { name: "cuda", toolchain: true, device: false, remote: true }] }),
        verify: () => ({
          status: "green", summary: "", test_commands: "t", t_oracle_s: 8,
          backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 4 }, { backend: "cuda", built: true, ran: false }],
        }),
      }),
    );
    expect(run.value).toMatchObject({ backends: [{ name: "cpu", where: "local" }, { name: "cuda", where: "build-only" }], compute: null, landed: ["df-mp2"] });
    expect(run.calls.find((c) => c.label === "port-df-mp2-cuda")!.prompt).not.toContain("tack compute submit");
    const deliver = run.calls.find((c) => c.label === "deliver-w1")!.prompt;
    expect(deliver).toContain("OPEN PULL REQUESTS");
    expect(deliver).toContain("label tack");
  });

  it("stops on a stalled census and on a blocked bootstrap", async () => {
    const stalled = await runAutodev({ stall_waves: 2 }, happy({ census: () => ({ gaps_remaining: 3, items: [], summary: "" }) }));
    expect(stalled.value).toMatchObject({ status: "census_stalled", waves: 2 });
    const unresearched = await runAutodev({ optimize_rounds: 0 }, happy({ research: () => ({ status: "blocked", plan: "no primary source" }) }));
    expect(unresearched.value.blocked).toEqual([{ slug: "df-mp2", wave: 1, why: "research blocked: no primary source", branch: null }]);
    expect(JSON.parse(JSON.stringify(unresearched.value))).toEqual(unresearched.value);
    const blocked = await runAutodev({}, happy({ bootstrap: () => ({ status: "blocked", summary: "no repo", branch: "", backends: [] }) }));
    expect(blocked.value).toEqual({ status: "blocked", summary: "no repo" });
  });
});
