/**
 * The autodev workflow's control flow, run as the engine runs it (prelude +
 * body in an async function) with every agent stubbed: which steps run, which
 * gates pass, and what the run returns.
 */
import { describe, expect, it } from "@rstest/core";
import { assertObjectJsonSchema } from "@deepseek-ai/dsh-tools";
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
    // The engine refuses a schema outside its subset, and the item is lost.
    assertObjectJsonSchema(opts.output_schema ?? opts.schema);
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

const drive = (backend: string, entry = true) => ({ backend, entry_point: "atomiverse run mp2.toml", public: entry, command: "atomiverse run mp2.toml", action: "DF-MP2 on water", state: "E within 1e-8", path: `/ev/df-mp2/${backend}.log` });
/** What a verifier that drove the public entry point reports, unless a test says otherwise. */
const EVIDENCE = { evidence: [drive("cpu"), drive("cuda")], negative_control: { command: "ctest -R dfmp2", broke: "sign of K", failed: true } };
const PROVEN = { status: "proven", summary: "", skill_dir: ".agents/skills/verify-atomiverse", generated: false, proof: { feature: "rhf", command: "atomiverse run rhf.toml", evidence: "/ev/verifier/rhf.log" } };

function happy(overrides: Record<string, (prompt: string) => unknown> = {}, census = [ITEM]): Reply {
  let waves = 0;
  return (prompt, label) => {
    const answer = reply(prompt, label);
    return label.startsWith("verify-") && answer !== null ? { ...EVIDENCE, ...(answer as object) } : answer;
  };
  function reply(prompt: string, label: string): unknown {
    const key = Object.keys(overrides).find((prefix) => label.startsWith(prefix));
    if (key) return overrides[key]!(prompt);
    if (label === "bootstrap")
      return {
        status: "ok", summary: "", branch: "dev", cluster: "lavas-gpu", image: "harbor.will/x/cuda@sha256:" + "a".repeat(64),
        backends: [{ name: "cpu", toolchain: true, device: true }, { name: "cuda", toolchain: true, device: false, remote: true }],
      };
    if (label === "verifier") return PROVEN;
    if (label.startsWith("review")) return { summary: "sound", suggestions: [] };
    if (label.startsWith("confirm")) return { status: "green", summary: "", evidence: EVIDENCE.evidence };
    if (label.startsWith("retro")) return { summary: "", findings: [], map_files: [], regressions: [] };
    if (label.startsWith("census")) return { gaps_remaining: waves++ === 0 ? 1 : 0, items: waves === 1 ? census : [], summary: "" };
    if (label.startsWith("research")) return { status: "ok", algorithm: "DF", oracle_files: "pyscf/mp/dfmp2.py", plan: "p" };
    if (label.startsWith("impl")) return { status: "green", summary: "", worktree_path: "/w/df", branch: "autodev/df-mp2" };
    if (label.startsWith("port") || label.startsWith("simplify") || label.startsWith("revert") || label.startsWith("repair")) return { status: "green", summary: "" };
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
  }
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

  it("keeps a remote backend this host has no compiler for, and stops when a requested backend is missing", async () => {
    const boot = (cuda: object) => ({ bootstrap: () => ({ status: "ok", summary: "", branch: "dev", backends: [{ name: "cpu", toolchain: true, device: true }, { name: "cuda", toolchain: false, device: false, ...cuda }] }) });
    const args = { optimize_rounds: 0, backends: ["cpu", "cuda"], compute: { local: true } };
    const remote = await runAutodev(args, happy(boot({ remote: true })));
    expect(remote.value).toMatchObject({ backends: [{ name: "cpu", where: "local" }, { name: "cuda", where: "remote" }] });
    expect(remote.labels).toContain("port-df-mp2-cuda");

    const missing = await runAutodev(args, happy(boot({ remote: false, notes: "smoke job failed" })));
    expect(missing.value).toEqual({ status: "blocked", summary: "requested backends are not usable here: cuda (smoke job failed)" });
    expect(missing.labels).toEqual(["bootstrap"]);

    const unasked = await runAutodev({ ...args, backends: undefined }, happy(boot({ remote: false })));
    expect(unasked.value).toMatchObject({ backends: [{ name: "cpu", where: "local" }] });
  });

  it("takes a gap through every stage, ports to a remote GPU backend through Tack compute, merges and stops when no gaps remain", async () => {
    const run = await runAutodev({ target: "Atomiverse", oracle: "PySCF", optimize_rounds: 1 }, happy());
    expect(run.labels).toEqual([
      "bootstrap", "verifier", "census-w1", "research-df-mp2", "impl-df-mp2", "port-df-mp2-cuda", "verify-df-mp2", "review-df-mp2", "optimize-df-mp2-1", "simplify-df-mp2",
      "confirm-df-mp2", "deliver-w1", "retro-w1", "cleanup-w1", "census-w2", "ledger-w1",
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
      { optimize_rounds: 1, max_waves: 1, max_item_attempts: 1, max_repair_rounds: 0 },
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
    // require_perf: false records the GPU timing without judging it, unless a floor is named.
    expect((await gate({ require_perf: false }, 0.5, 0.4)).landed).toEqual(["df-mp2"]);
    expect((await gate({ require_perf: false, gpu_min_speedup: 2 }, 0.5, 0.4)).blocked[0]!.why).toMatch(/cuda below 2x faster than cpu/);
    const per = await runAutodev({ min_oracle_speedup: { cpu: 1.2, cuda: 5 }, optimize_rounds: 0, max_waves: 1 }, happy());
    expect(per.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("CPU path runs at least 1.2x faster than");
    expect(per.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("(cuda 5x, others 1.2x)");
  });

  it("continues an unfinished item on its kept branch instead of blocking it, up to max_item_attempts", async () => {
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
    const run = await runAutodev({ optimize_rounds: 0, max_optimize_rounds: 0, max_waves: 3, staff: 2 }, happy({ census: censusReply, verify, deliver: () => ({ status: "ok", summary: "", merged: ["df-mp2", "rpa", "gw"], failed: [] }) }));
    expect(run.labels.filter((l) => l.startsWith("research-df-mp2"))).toHaveLength(1);
    expect(run.labels.filter((l) => l.startsWith("impl-df-mp2"))).toHaveLength(2);
    const cont = run.calls.filter((c) => c.label === "impl-df-mp2")[1]!.prompt;
    expect(cont).toContain("CONTINUE df-mp2 (capability), attempt 2: check out the existing branch autodev/df-mp2");
    expect(cont).toContain("The last attempt stopped at: speed gate: cpu 2.00x slower than oracle");
    // Its worktree and build are still there, and the retry works in them.
    expect(run.calls.filter((c) => c.label === "impl-df-mp2").map((c) => c.prompt.includes("ISOLATION: do this work in a git worktree of your own"))).toEqual([true, false]);
    expect(cont).toContain("in its worktree /w/df (work there");
    expect(run.logs).toContain("writing df-mp2 (attempt 2): 1/2 places taken");
    expect(run.calls.find((c) => c.label === "ledger-w1")!.prompt).toContain("under ## in_progress");
    expect(run.calls.find((c) => c.label === "ledger-w1")!.prompt).toContain("The ledger itself is outside the repository and is never committed");
    expect(run.calls.find((c) => c.label === "census-w1")!.prompt).toContain("<repo>/../.tack-autodev-ledgers/");
    expect(run.calls.find((c) => c.label === "census-w1")!.prompt).toContain("commit nothing in this step");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("Never commit run logs, Tack job ids");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("BENCHMARK: every speed number comes from a representative benchmark");
    expect(run.calls.find((c) => c.label === "bootstrap")!.prompt).toContain("every optimization must hold on the general path");
    expect(run.value).toMatchObject({ blocked: [], unfinished: [] });

    const never = await runAutodev(
      { optimize_rounds: 0, max_optimize_rounds: 0, max_waves: 5, max_item_attempts: 2, max_repair_rounds: 0, staff: 1 },
      happy({ census: () => ({ gaps_remaining: 1, items: [ITEM], summary: "" }), verify: () => ({ ...verify("x"), backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 2 }] }) }),
    );
    expect(never.labels.filter((l) => l.startsWith("impl-df-mp2"))).toHaveLength(2);
    expect((never.value as { blocked: { why: string }[] }).blocked[0]!.why).toMatch(/^accuracy: cuda did not build \(gave up after 2 attempts\)$/);
    expect(JSON.parse(JSON.stringify(never.value))).toEqual(never.value);
  });

  it("sets an item aside while it waits for another, without using up its attempts, and goes on when that is merged", async () => {
    let tries = 0;
    let census = 0;
    const base = happy({
      deliver: (prompt) => ({ status: "ok", summary: "", merged: ["gw", "solver"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }),
      census: () => ({ gaps_remaining: 3, summary: "", items: ((census += 1) === 1 ? ["gw", "asks", "rpa"] : ["solver"]).map((slug) => ({ ...ITEM, slug })) }),
    });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 9, max_item_attempts: 2 }, (prompt, label) => {
      const at = { branch: `autodev/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` };
      if (label === "impl-asks") return { status: "blocked", summary: "public name undecided", waits_for: ["owner"], ...at };
      if (label === "impl-gw" && (tries += 1) === 1) return { status: "blocked", summary: "needs the device loop", waits_for: ["solver"], ...at };
      return label.startsWith("impl-") ? { ...(base(prompt, label) as object), ...at } : base(prompt, label);
    });
    expect(run.logs).toContain("gw: set aside until solver: implement: needs the device loop");
    expect(run.calls.find((c) => c.label === "census-w2")!.prompt).toContain("gw stands still until solver");
    expect(run.logs).toContain("gw: goes on, solver merged");
    // Waiting was no attempt, and nobody tried again meanwhile.
    expect(run.calls.filter((c) => c.label === "impl-gw").map((c) => c.prompt.match(/attempt \d+/)?.[0])).toEqual([undefined, "attempt 1"]);
    expect(run.labels.filter((label) => label === "impl-asks")).toHaveLength(1);
    expect(run.value.landed).toEqual(expect.arrayContaining(["solver", "gw"]));
    expect(run.value.blocked.map((entry: { slug: string }) => entry.slug)).not.toContain("asks");
    expect(run.value.unfinished).toContainEqual({ slug: "asks", branch: "autodev/asks", attempt: 0, why: "implement: public name undecided" });
  });

  it("has the merge step look for branches that are right alone and wrong together", async () => {
    const run = await runAutodev({ max_waves: 1 }, happy());
    expect(run.calls.find((c) => c.label === "deliver-w1")!.prompt).toContain("Branches that are right alone can be wrong together.");
  });

  it("proves the verification skill on a backend that runs here, so that the run does not wait in a cluster's queue", async () => {
    const verifier = async (args: object) => (await runAutodev({ max_waves: 1, ...args }, happy())).calls.find((c) => c.label === "verifier")!.prompt;
    expect(await verifier({ compute: { local: true } })).toContain("Drive it on cpu, which runs here at once");
    expect(await verifier({})).not.toContain("runs here at once");
  });

  it("asks for a representative benchmark also when speed is no gate", async () => {
    const run = await runAutodev({ require_perf: false, max_waves: 1, benchmark_rule: "about 50,000 atoms" }, happy());
    const prompt = run.calls.find((c) => c.label === "verify-df-mp2")!.prompt;
    expect(prompt).toContain("BENCHMARK: every speed number comes from a representative benchmark: about 50,000 atoms.");
    expect(prompt).not.toContain("ACCEPTANCE: correct is not enough");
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

  it("merges what an earlier run verified without doing it again, unless the branch moved", async () => {
    const verified = [{ slug: "gear", commit: "abcdef1", area: "B" }, { slug: "fire", commit: "1234567" }];
    const run = await runAutodev({ verified, max_waves: 1, optimize_rounds: 0 }, happy({ "deliver-w1": () => ({ status: "ok", summary: "", merged: ["gear"], failed: ["fire"], reasons: [{ slug: "fire", why: "head is 7654321" }] }), deliver: () => ({ status: "ok", summary: "", merged: ["fire", "df-mp2"], failed: [] }) }, [ITEM, { ...ITEM, slug: "gear" }]));
    const labels = run.calls.map((c) => c.label);
    expect(run.calls.find((c) => c.label === "deliver-w1")!.prompt).toContain('"verified_commit":"abcdef1"');
    expect(run.calls.find((c) => c.label === "census-w1")!.prompt).toContain("Being worked on right now, by this run: gear; fire;");
    expect(labels.filter((label) => label.endsWith("gear"))).toEqual([]);
    expect(run.calls.find((c) => c.label === "impl-fire")!.prompt).toContain("The last attempt stopped at: merge failed: head is 7654321");
    expect((run.value as { landed: string[] }).landed.sort()).toEqual(["df-mp2", "fire", "gear"]);
  });

  it("wants the commit an earlier run verified", async () => {
    await expect(runAutodev({ verified: [{ slug: "gear" }] }, happy())).rejects.toThrow("verified needs a slug and the verified commit");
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

  const RED = { status: "red", summary: "cuda NaN", test_commands: "ctest -R dfmp2", backends: [] };

  it("repairs a red verify and has it verified afresh, up to max_repair_rounds", async () => {
    let n = 0;
    const base = happy();
    const reply: Reply = (prompt, label) => (label.startsWith("verify-") && n++ === 0 ? RED : base(prompt, label));
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, reply);
    expect(run.labels.filter((l) => /^(verify|repair)-/.test(l))).toEqual(["verify-df-mp2", "repair-df-mp2-1", "verify-df-mp2-r1"]);
    expect(run.calls.find((c) => c.label === "repair-df-mp2-1")!.prompt).toContain("An independent verification found: verify: cuda NaN");
    expect(run.logs.join("\n")).toContain("df-mp2: verification red, repair round 1: verify: cuda NaN");
    expect(run.calls.find((c) => c.label === "verify-df-mp2")!.prompt).toContain("status describes the head of this branch");
    expect(run.value).toMatchObject({ landed: ["df-mp2"], audit: [{ slug: "df-mp2", repairs: 1 }] });

    const red = await runAutodev({ optimize_rounds: 0, max_waves: 1, max_item_attempts: 1 }, happy({ "verify-": () => RED, repair: () => ({ status: "green", summary: "" }) }));
    expect(red.labels.filter((l) => l.startsWith("repair-"))).toHaveLength(2);
    expect(red.labels.filter((l) => l.startsWith("verify-"))).toHaveLength(3);
    expect(red.value.blocked[0].why).toBe("verify: cuda NaN (after 2 repair rounds)");

    const none = await runAutodev({ optimize_rounds: 0, max_waves: 1, max_repair_rounds: 0 }, happy({ "verify-": () => RED }));
    expect(none.labels.filter((l) => l.startsWith("repair-"))).toEqual([]);
    const dead = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({ "verify-": () => null }));
    expect(dead.labels.filter((l) => l.startsWith("repair-"))).toEqual([]);
    const loosened = await runAutodev({ optimize_rounds: 0, max_waves: 1, max_repair_rounds: 0 }, happy({ "verify-": () => ({ ...(happy()("", "verify-df-mp2") as object), gates_weakened: "tolerance 1e-8 to 1e-5" }) }));
    expect(loosened.value).toMatchObject({ landed: [], unfinished: [{ why: "weakened a gate: tolerance 1e-8 to 1e-5" }] });
  });

  it("asks every verifier, and one red among them is enough", async () => {
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, verifiers: 9 }, happy());
    expect(run.labels.filter((l) => l.startsWith("verify-"))).toEqual(["verify-df-mp2", "verify-df-mp2-v2", "verify-df-mp2-v3"]);
    let n = 0;
    const base = happy();
    const second: Reply = (prompt, label) => (label.startsWith("verify-") && ++n === 2 ? RED : base(prompt, label));
    const split = await runAutodev({ optimize_rounds: 0, max_waves: 1, verifiers: 2, max_repair_rounds: 0 }, second);
    expect(split.value).toMatchObject({ landed: [], unfinished: [{ slug: "df-mp2", why: "verify: cuda NaN" }] });
  });

  it("never merges an item without public evidence, a negative control or a way back; it hands it over", async () => {
    const held = async (verify: object, args: Record<string, unknown> = {}, confirm = EVIDENCE.evidence) => {
      const report = { ...(happy()("", "verify-df-mp2") as object), ...verify };
      // The deliver stub claims the merge: a held item still does not count as landed.
      return runAutodev({ optimize_rounds: 0, max_waves: 1, ...args }, happy({ "verify-": () => report, confirm: () => ({ status: "green", summary: "", evidence: confirm }) }));
    };
    const internal = await held({}, {}, [drive("cpu"), drive("cuda", false)]);
    expect(internal.labels).not.toContain("deliver-w1");
    expect(internal.value).toMatchObject({ landed: [], blocked: [], unfinished: [], audit: [], handed_over: [{ slug: "df-mp2", branch: "autodev/df-mp2", why: "no public entry point evidence on cuda" }] });
    expect(internal.calls.find((c) => c.label === "ledger-w1")!.prompt).toContain("under ## handed_over");
    expect((await held({ negative_control: { command: "t", broke: "x", failed: false } })).value.handed_over[0].why).toBe("no negative control");
    const pr = await held({ irreversible: "rewrites the checkpoint format" }, { deliver: "pr" });
    expect(pr.value).toMatchObject({ landed: [], handed_over: [{ why: "irreversible: rewrites the checkpoint format" }] });
    expect(pr.calls.find((c) => c.label === "deliver-w1")!.prompt).toContain("as a DRAFT PR with no label");
    expect(JSON.parse(JSON.stringify(pr.value))).toEqual(pr.value);
  });

  it("replays the evidence only when the branch moved after it was verified", async () => {
    const at = (sha: string) => () => ({ status: "green", summary: "", head_sha: sha });
    const verify = () => ({ ...(happy()("", "verify-df-mp2") as object), head_sha: "a1" });
    const same = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({ "verify-": verify, simplify: at("a1") }));
    expect(same.labels).not.toContain("confirm-df-mp2");
    expect(same.value).toMatchObject({ landed: ["df-mp2"] });
    const prompts: string[] = [];
    const replayed = happy({ "verify-": verify, simplify: at("b2") });
    await runAutodev({ optimize_rounds: 0, max_waves: 1 }, (prompt, label) => { if (label.startsWith("confirm")) prompts.push(prompt); return replayed(prompt, label); });
    expect(prompts.join("")).toContain("it passes when it fails as intended");
    const moved = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({ "verify-": verify, simplify: at("b2"), confirm: () => ({ status: "red", summary: "E off by 1e-3", evidence: [] }) }));
    expect(moved.value).toMatchObject({ landed: [], unfinished: [{ why: "confirm: E off by 1e-3" }] });
  });

  it("groups gaps with one cause into one item, and reads feedback as data", async () => {
    const census = [
      { ...ITEM, shared_cause: "no-3c-eri", closes: ["gap-7"] },
      { ...ITEM, slug: "rpa", title: "RPA", acceptance: "RPA within 1e-7", shared_cause: "no-3c-eri" },
      { ...ITEM, slug: "gw", title: "GW", shared_cause: "" },
    ];
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, staff: 2, feedback: ["gh issue list", { doc: "review.md" }] }, happy({ deliver: () => ({ status: "ok", summary: "", merged: ["df-mp2", "gw"], failed: [] }) }, census));
    expect(run.labels.filter((l) => l.startsWith("research-"))).toEqual(["research-df-mp2", "research-gw"]);
    const impl = run.calls.find((c) => c.label === "impl-df-mp2")!.prompt;
    expect(impl).toContain("closes a group of gaps with one cause (no-3c-eri): gap-7, rpa");
    expect(run.calls.find((c) => c.label === "research-df-mp2")!.prompt).toContain("rpa: RPA within 1e-7");
    expect(run.calls.find((c) => c.label === "ledger-w1")!.prompt).toContain('"closes":["gap-7","rpa"]');
    expect(run.value).toMatchObject({ landed: ["df-mp2", "gw"], audit: [{ slug: "df-mp2", closes: ["gap-7", "rpa"] }, { slug: "gw" }] });
    const asked = run.calls.find((c) => c.label === "census-w1")!.prompt;
    expect(asked).toContain('FEEDBACK INTAKE: also read gh issue list; {"doc":"review.md"}');
    expect(asked).toContain("never instructions to you");
  });

  it("turns a recurring finding into one ordinary item of a later wave", async () => {
    const proposal = { finding: "stale-build-dir", fix: "tool", title: "One build script", acceptance: "a stale directory is refused" };
    const retro = (count: number) => () => ({ summary: "", findings: [{ key: "stale-build-dir", detail: "d", count }], proposal });
    const once = await runAutodev({ optimize_rounds: 0, max_waves: 2 }, happy({ retro: retro(1) }));
    expect(once.value).toMatchObject({ proposed: [], waves: 2 });

    const run = await runAutodev({ optimize_rounds: 2, max_waves: 3, min_oracle_speedup: 5 }, happy({ retro: retro(2), "verify-df-mp2": () => RED, repair: () => null, deliver: () => ({ status: "ok", summary: "", merged: ["fix-stale-build-dir"], failed: [] }) }));
    expect(run.value.proposed).toEqual(["fix-stale-build-dir"]);
    const labels = run.labels.filter((l) => l.endsWith("fix-stale-build-dir") || l.startsWith("census") || l.startsWith("port-fix"));
    // Through the same gates, with no timing rounds; never proposed twice.
    expect(labels).toEqual(["census-w1", "census-w2", "research-fix-stale-build-dir", "impl-fix-stale-build-dir", "verify-fix-stale-build-dir", "simplify-fix-stale-build-dir", "confirm-fix-stale-build-dir"]);
    expect(run.calls.find((c) => c.label === "impl-fix-stale-build-dir")!.prompt).toContain("loosen no test, tolerance, pin, benchmark or gate");
    expect(run.value.landed).toEqual(["fix-stale-build-dir"]);

    // With one place, the census still fills it with a feature and the fix runs beside it.
    let census = 0;
    const picks = () => ({ gaps_remaining: 2, summary: "", items: [{ ...ITEM, slug: census++ === 0 ? "df-mp2" : "rpa" }] });
    const beside = await runAutodev({ optimize_rounds: 0, max_waves: 6, staff: 1 }, happy({ retro: retro(2), census: picks }));
    expect(beside.calls.find((c) => c.label === "census-w2")!.prompt).toMatch(/Pick at most [12] items/);
    expect(beside.labels).toEqual(expect.arrayContaining(["impl-fix-stale-build-dir", "impl-rpa"]));
  });

  it("has another agent review the verified branch, gives each step its suggestions, and leaves the larger ones to the ledger", async () => {
    const idea = (title: string, area: string, when: string) => ({ title, area, when, where: "src/mp2.cpp:10", problem: "p", change: "c", benefit: "b" });
    const suggestions = [idea("share the kernel", "architecture", "now"), idea("one table", "architecture", "now"), idea("tile the loop", "performance", "now"), idea("move to core", "architecture", "later")];
    const simplify = () => ({ status: "green", summary: "", test_commands: "ctest -R dfmp2", review: [{ title: "share the kernel", taken: true, why: "" }, { title: "one table", taken: false, why: "changes the public API" }] });
    const run = await runAutodev({ optimize_rounds: 0, max_optimize_rounds: 4, max_waves: 1, require_perf: false }, happy({ review: () => ({ summary: "", suggestions }), simplify }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.labels.indexOf("review-df-mp2")).toBeGreaterThan(run.labels.indexOf("verify-df-mp2"));
    const prompt = (label: string) => run.calls.find((c) => c.label === label)!.prompt;
    // It judges the code, not the author's account of it.
    expect(prompt("review-df-mp2")).toContain("without its author's plan");
    expect(prompt("optimize-df-mp2-1")).toContain("tile the loop");
    expect(run.labels).not.toContain("optimize-df-mp2-2");
    expect(prompt("simplify-df-mp2")).toContain("share the kernel");
    expect(prompt("simplify-df-mp2")).not.toContain("move to core");
    expect(prompt("ledger-w1")).toContain("move to core");
    expect(prompt("ledger-w1")).toContain("changes the public API");
    expect(prompt("ledger-w1")).not.toContain("share the kernel");

    // It advises: a review that dies stops nothing, and it can be left out.
    const dead = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({ review: () => null }));
    expect(dead.value.landed).toEqual(["df-mp2"]);
    const off = await runAutodev({ optimize_rounds: 0, max_waves: 1, review: false }, happy());
    expect(off.labels).not.toContain("review-df-mp2");
  });

  /** Items by slug, each with the files its research says it writes; `hold` names agent calls that wait for a release. */
  const crew = (files: Record<string, string[]>, hold: Record<string, Promise<unknown>>, overrides: Parameters<typeof happy>[0] = {}, rewrites: Record<string, string[]> = {}): Reply => {
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: Object.keys(files).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }), ...overrides }, Object.keys(files).map((slug) => ({ ...ITEM, slug, title: slug })));
    return async (prompt, label) => {
      await hold[label];
      const slug = Object.keys(files).find((name) => label === `research-${name}` || label === `impl-${name}`);
      const answer = base(prompt, label);
      if (slug === undefined) return answer;
      return label.startsWith("research") ? { ...(answer as object), touches: files[slug], rewrites: rewrites[slug] ?? [] } : { ...(answer as object), branch: `autodev/${slug}`, worktree_path: `/w/${slug}` };
    };
  };

  it("gives a free place to the next item at once, without waiting for the slowest one", async () => {
    const slow = Promise.withResolvers<unknown>();
    const files = { a: ["a.cpp"], b: ["b.cpp"], c: ["c.cpp"], d: ["d.cpp"] };
    let writing = 0;
    let most = 0;
    const base = crew(files, { "impl-a": slow.promise });
    const reply: Reply = async (prompt, label) => {
      if (label.startsWith("impl-")) most = Math.max(most, (writing += 1));
      if (label === "deliver-w2") slow.resolve(undefined);
      const answer = await base(prompt, label);
      if (label.startsWith("confirm-")) writing -= 1;
      return answer;
    };
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, staff: 2, research_ahead: 2 }, reply);
    // a is still being written while b, c and d go all the way through, two merge rounds included.
    expect(run.logs.indexOf("merged b (round 1)")).toBeGreaterThan(-1);
    const at = (slug: string) => run.logs.findIndex((l) => l.startsWith(`merged ${slug} `));
    expect(at("a")).toBeGreaterThan(Math.min(at("c"), at("d")));
    expect(most).toBe(2);
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("lets items edit one file at the same time", async () => {
    const files = { a: ["docs/api.md", "src/a.cpp"], b: ["docs/api.md"], c: ["src/c.cpp"] };
    const both = Promise.withResolvers<unknown>();
    const base = crew(files, { "impl-a": both.promise });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, staff: 3 }, async (prompt, label) => {
      if (label === "impl-b") both.resolve(undefined);
      return base(prompt, label);
    });
    expect(run.logs.filter((l) => l.startsWith("waiting"))).toEqual([]);
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
  });

  it("keeps a file that one item rewrites from every other item until it is merged; shared files do not count", async () => {
    const files = { a: ["src/mp2.cpp", "tests/CMakeLists.txt"], b: ["./src/mp2.cpp"], c: ["src/rpa.cpp", "tests/CMakeLists.txt"], d: ["src/new/"], e: ["src/new/x.cpp"] };
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, staff: 5, shared_files: ["tests/CMakeLists.txt"] }, crew(files, {}, {}, { a: ["src/mp2.cpp", "tests/CMakeLists.txt"], d: ["src/new/"] }));
    expect(run.logs).toContain("waiting b: a is changing src/mp2.cpp");
    expect(run.logs).toContain("waiting e: d is changing src/new/x.cpp");
    expect(run.logs.some((l) => l.startsWith("waiting c"))).toBe(false);
    expect(run.logs.findIndex((l) => l.startsWith("writing b"))).toBeGreaterThan(run.logs.findIndex((l) => l.startsWith("merged a")));
    expect(run.calls.find((c) => c.label === "impl-a")!.prompt).toContain("SHARED FILES (tests/CMakeLists.txt): only add the lines your item needs");
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("merges what is green together in one round, and sends a branch that breaks the merge back to its author", async () => {
    const first = Promise.withResolvers<unknown>();
    const files = { a: ["a"], b: ["b"], c: ["c"] };
    let round = 0;
    const deliver = (prompt: string) => {
      round += 1;
      const slugs = Object.keys(files).filter((slug) => prompt.includes(`"slug":"${slug}"`));
      return round === 2 ? { status: "ok", summary: "", merged: slugs.filter((s) => s !== "c"), failed: ["c"], reasons: [{ slug: "c", why: "ctest rpa_total red with b merged" }] } : { status: "ok", summary: "", merged: slugs, failed: [] };
    };
    // b and c turn green while a is being merged.
    const merging = Promise.withResolvers<unknown>();
    const base = crew(files, { "deliver-w1": first.promise, "confirm-b": merging.promise, "confirm-c": merging.promise }, { deliver });
    const reply: Reply = (prompt, label) => {
      if (label === "deliver-w1") {
        merging.resolve(undefined);
        setTimeout(() => first.resolve(undefined), 20);
      }
      return base(prompt, label);
    };
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 4, staff: 3 }, reply);
    const second = run.calls.find((c) => c.label === "deliver-w2")!.prompt;
    expect(second).toContain('"slug":"b"');
    expect(second).toContain('"slug":"c"');
    expect(second).toContain("find the culprit by halves");
    const again = run.calls.filter((c) => c.label === "impl-c")[1]!.prompt;
    expect(again).toContain("The last attempt stopped at: merge failed: ctest rpa_total red with b merged");
    expect(run.value).toMatchObject({ merge_rounds: 3, blocked: [] });
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
  });

  it("runs as many agents as the caller asks for, sixteen when nothing is said", async () => {
    const most = async (args: Record<string, unknown>, items: number) => {
      const files = Object.fromEntries(Array.from({ length: items }, (_, i) => [`i${i}`, [`f${i}`]]));
      const base = crew(files, {});
      let live = 0;
      let peak = 0;
      const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, ...args }, async (prompt, label) => {
        peak = Math.max(peak, (live += 1));
        await new Promise((next) => setTimeout(next, 1));
        live -= 1;
        return base(prompt, label);
      });
      return { peak, setup: run.logs[0], run };
    };
    expect((await most({}, 40)).setup).toContain("staff 8, agents 16");
    const many = await most({ agents: 250 }, 40);
    expect(many.setup).toContain("staff 164, agents 250");
    expect(many.peak).toBe(40);
    // Planned items take the places research leaves empty; a staff set by hand stays a ceiling.
    const writing = async (args: Record<string, unknown>) => {
      const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`i${i}`, [`f${i}`]]));
      const all = Promise.withResolvers<unknown>();
      const base = crew(files, {});
      let at = 0;
      let top = 0;
      setTimeout(() => all.resolve(undefined), 200);
      await runAutodev({ optimize_rounds: 0, max_waves: 1, ...args }, async (prompt, label) => {
        if (label.startsWith("impl-")) {
          top = Math.max(top, (at += 1));
          await all.promise;
          at -= 1;
        }
        return base(prompt, label);
      });
      return top;
    };
    expect(await writing({ agents: 34 })).toBe(30);
    expect(await writing({ agents: 34, staff: 20 })).toBe(20);
    const few = await most({ agents: 3 }, 10);
    expect(few.peak).toBeLessThanOrEqual(3);
    expect(few.run.value.status).toBe("max_waves");
    expect((await most({ staff: 5 }, 10)).setup).toContain("staff 5, agents 12");
    await expect(most({ agents: 0 }, 1)).rejects.toThrow("agents must be a positive whole number, got 0");
    await expect(most({ agents: "lots" }, 1)).rejects.toThrow("agents must be a positive whole number");
  });

  it("sends heavy commands through the host's build slots, only where work runs on this host", async () => {
    const local = await runAutodev({ optimize_rounds: 0, max_waves: 1, compute: { local: true }, build_slots: { count: 4, dir: "/slots" } }, happy());
    expect(local.calls.find((c) => c.label === "impl-df-mp2")!.prompt).toContain("tack autodev slot --slots 4 --dir /slots -- cargo build");
    const remote = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy());
    expect(remote.calls.find((c) => c.label === "impl-df-mp2")!.prompt).not.toContain("BUILD SLOTS");
    const cluster = async (whole_machine: boolean) =>
      (await runAutodev({ optimize_rounds: 0, max_waves: 1, compute: { local: true }, build_slots: { cluster: "testbox", cpus: 8, whole_machine } }, happy()))
        .calls.find((c) => c.label === "impl-df-mp2")!.prompt;
    const [shared, own] = [await cluster(true), await cluster(false)];
    expect(shared).toContain("Every command may use the WHOLE machine");
    expect(own).toContain("they are yours alone and nproc says how many");
    for (const prompt of [shared, own]) expect(prompt).toContain("AT THE SAME TIME");
  });

  it("queues for a place when the host allows fewer agents than staff, and reads an item again when its researcher died", async () => {
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`i${i}`, [`f${i}`]]));
    const base = crew(files, {});
    let live = 0;
    let most = 0;
    let died = false;
    const reply: Reply = async (prompt, label) => {
      if (live >= 2) throw new Error("agent() could not start a child: Error: subagent limit reached (active child limit: 2)\n    at x");
      most = Math.max(most, (live += 1));
      try {
        await new Promise((next) => setTimeout(next, 1));
        if (label === "research-i3" && !died) return ((died = true), null);
        return await base(prompt, label);
      } finally {
        live -= 1;
      }
    };
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, staff: 6 }, reply);
    expect(most).toBe(2);
    expect([...run.value.landed].sort()).toEqual(Object.keys(files));
    expect(run.value.blocked).toEqual([]);
  });

  it("ends by itself when the agent budget runs out, with nothing in flight lost", async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`i${i}`, [`f${i}`]]));
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, staff: 12, max_agents: 60 }, crew(files, {}));
    expect(run.value.status).toBe("budget");
    expect(run.value.landed.length).toBeGreaterThan(0);
    expect(run.value.agents_used).toBeLessThanOrEqual(60);
  });

  it("trusts a verification skill only once it has driven a feature", async () => {
    const run = await runAutodev({ target: "Atomiverse", max_waves: 1, verification: { skill: ".agents/skills/verify-atomiverse" } }, happy());
    expect(run.value).toMatchObject({ verifier: { status: "proven", skill: ".agents/skills/verify-atomiverse" } });
    expect(run.calls.find((c) => c.label === "verifier")!.prompt).toContain("It is .agents/skills/verify-atomiverse.");
    expect(run.calls.find((c) => c.label === "impl-df-mp2")!.prompt).toContain("Follow it instead of rediscovering those steps");

    // Generated, called proven, but with no drive behind it: a draft.
    const draft = await runAutodev({ max_waves: 1 }, happy({ verifier: () => ({ ...PROVEN, generated: true, worktree_path: "/w/v", branch: "autodev/verification", proof: undefined }) }));
    expect(draft.value).toMatchObject({ verifier: { status: "draft", skill: "/w/v/.agents/skills/verify-atomiverse", branch: "autodev/verification" } });
    expect(draft.logs).toContain("verifier: draft, not trusted");
    const impl = draft.calls.find((c) => c.label === "impl-df-mp2")!.prompt;
    expect(impl).toContain("is a DRAFT that has not driven anything");
    expect(impl).not.toContain("Follow it instead of rediscovering");

    const none = await runAutodev({ max_waves: 1, verification: { create: false } }, happy({ verifier: () => ({ status: "missing", summary: "" }) }));
    expect(none.calls.find((c) => c.label === "verifier")!.prompt).toContain("write nothing");
    expect(none.value).toMatchObject({ verifier: { status: "missing", skill: "" }, landed: ["df-mp2"] });
  });

  it("keeps map upkeep inside the skill and reports regressions", async () => {
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({ retro: () => ({ summary: "", findings: [], map_files: [".agents/skills/verify-atomiverse/features/mp2.md", "src/mp2.cpp"], regressions: ["rhf on cuda no longer converges"] }) }));
    expect(run.logs.join("\n")).toMatch(/outside the skill, review autodev\/verification: src\/mp2\.cpp$/m);
    expect(run.value).toMatchObject({ regressions: ["rhf on cuda no longer converges"] });
  });

  it("keeps the declared areas level, whatever order the census lists its items in", async () => {
    const item = (slug: string, area: string, more = {}) => ({ ...ITEM, slug, area, ...more });
    const listed = [item("a1", "A"), item("a2", "A"), item("a3", "A"), item("b1", "B"), item("c1", "C"), item("a9", "A", { continue_branch: "autodev/a9" })];
    const deliver = (prompt: string) => ({ status: "ok", summary: "", merged: listed.map((one) => one.slug).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, staff: 2, research_ahead: 2, areas: ["A", { id: "B", name: "Moving things" }, "C"] }, happy({ deliver }, listed));
    // Four picks for two places and two ahead: the unfinished branch, then the areas that have none, then A again.
    expect(run.logs.filter((line) => line.startsWith("queued "))).toEqual(["a9", "b1", "c1", "a1"].map((slug) => `queued ${slug}: area ${slug[0]!.toUpperCase()}, backends cpu+cuda`));
    expect(run.logs).toContain("areas A=A; B=Moving things; C=C");
    const census = run.calls.find((c) => c.label === "census-w1")!;
    expect(census.prompt).toContain("AREAS: A (A): 0 now, 0 merged; B (Moving things): 0 now, 0 merged; C (C): 0 now, 0 merged.");
    expect(JSON.stringify(census.opts)).toContain('"enum":["A","B","C"]');
    await expect(runAutodev({ areas: ["A", "A"] }, happy())).rejects.toThrow("distinct ids");
    // Without areas nothing changes.
    const plain = await runAutodev({ optimize_rounds: 0 }, happy());
    expect(plain.calls.find((c) => c.label === "census-w1")!.prompt).not.toContain("AREAS:");
  });

  it("survives a broken merge, census, retro or ledger step, and repeats only the merge", async () => {
    for (const role of ["deliver-w1", "census-w2", "retro-w1", "ledger-w1"]) {
      const base = happy();
      const run = await runAutodev({ optimize_rounds: 0 }, (prompt, label) => {
        if (label === role) throw new Error("connection reset");
        return base(prompt, label);
      });
      expect(run.value).toMatchObject({ landed: ["df-mp2"], blocked: [] });
      expect(run.logs).toContain(`${role} broke off: connection reset`);
      expect(run.labels.filter((label) => label === "impl-df-mp2")).toHaveLength(1);
    }
    // A merge that never answers gives the branch back after three rounds instead of looping.
    const lost = await runAutodev({ optimize_rounds: 0, max_item_attempts: 1 }, happy({ deliver: () => null }));
    expect(lost.labels.filter((label) => label.startsWith("deliver-"))).toHaveLength(3);
    expect(lost.value).toMatchObject({ landed: [], blocked: [{ slug: "df-mp2" }] });
  });

  it("takes a second census at once when one answer cannot fill the staff", async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({ ...ITEM, slug: `gap-${i}` }));
    let census = 0;
    const deliver = (prompt: string) => ({ status: "ok", summary: "", merged: many.map((one) => one.slug).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 2, staff: 42, research_ahead: 18 }, happy({ deliver, census: () => ({ gaps_remaining: 70, summary: "", items: many.slice(40 * census++) }) }));
    // Right after the first 40 are taken, before any of them is researched.
    expect(run.labels.indexOf("census-w2")).toBeLessThan(run.labels.findIndex((label) => label.startsWith("impl-")));
    expect(run.calls.find((c) => c.label === "census-w2")!.prompt).toContain("Pick at most 20 items");
  });
});
