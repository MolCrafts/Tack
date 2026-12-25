/**
 * How far an autodev run has come, read from what the run itself reported:
 * the engine's agent calls (labels name the item and step) and the loop's log
 * lines (census picks, item verdicts). Each journal phase task gets the
 * progress of the current wave, in items through that phase or in calls.
 */
import { describe, expect, it } from "@rstest/core";
import { runProgress } from "../../packages/autodev/src/progress.ts";
import type { RunAgent, RunView } from "../../packages/autodev/src/runs.ts";

const PHASES = ["Bootstrap", "Verifier", "Census", "Research", "Implement", "Port", "Verify", "Optimize", "Simplify", "Deliver", "Retro", "Cleanup", "Ledger"].map((title) => ({ title }));

let clock = 0;
const at = () => new Date(Date.UTC(2026, 11, 13, 10, 0, clock++)).toISOString();

function builder() {
  const agents: RunAgent[] = [];
  const lines: RunView["lines"] = [];
  return {
    agents,
    lines,
    call(label: string, phase: string | undefined, outcome: RunAgent["outcome"] = "completed") {
      const startedAt = at();
      agents.push({ seq: agents.length + 1, label, ...(phase && { phase }), childId: `c${agents.length}`, outcome, startedAt, ...(outcome !== "running" && { endedAt: at() }) });
    },
    log(text: string) {
      lines.push({ at: at(), kind: "log", text });
    },
    run(extra: Partial<RunView> = {}): RunView {
      return { id: "r1", name: "autodev", description: "", phases: PHASES, status: "running", agents, lines, startedAt: lines[0]?.at ?? at(), ...extra };
    },
  };
}

/** Wave 1 took two items and finished them; wave 2 continues one and is mid-way. */
function twoWaves() {
  const b = builder();
  b.call("bootstrap", undefined);
  b.log("target Atomiverse, merge into dev, backends cpu (remote), cuda (remote), hip (build-only), staff 2, waves ≤ 3");
  b.call("census-w1", undefined);
  b.log("census w1: two gaps worth closing (gaps 9, taking rhf-gradient, mp2-df)");
  b.call("research-rhf-gradient", "Research");
  b.call("research-mp2-df", "Research");
  b.call("impl-rhf-gradient", "Implement");
  b.call("impl-mp2-df", "Implement");
  b.call("port-rhf-gradient-cuda", "Port");
  b.call("port-mp2-df-cuda", "Port");
  b.call("verify-rhf-gradient", "Verify");
  b.call("verify-mp2-df", "Verify");
  b.call("optimize-rhf-gradient-1", "Optimize");
  b.call("optimize-mp2-df-1", "Optimize");
  b.call("revert-mp2-df-1", "Optimize");
  b.call("simplify-rhf-gradient", "Simplify");
  b.call("simplify-mp2-df", "Simplify");
  b.log("rhf-gradient: green (cpu 1.40x faster than oracle, cuda 2.21x faster than cpu, cuda 3.10x faster than oracle (needs cpu 1.2x, cuda 3x faster than oracle))");
  b.log("mp2-df: continues next wave (attempt 1/4): speed gate: cpu 1.25x slower than oracle (needs cpu 1.2x faster than oracle)");
  b.call("deliver-w1", undefined);
  b.call("cleanup-w1", undefined);
  b.call("ledger-w1", undefined);
  b.call("census-w2", undefined);
  b.log("census w2: one new gap (gaps 7, taking mp2-df (continued), ccsd-t)");
  b.call("research-ccsd-t", "Research", "running");
  b.call("optimize-mp2-df-2", "Optimize", "running");
  return b;
}

const phase = (progress: ReturnType<typeof runProgress>, title: string) => progress.phases.find((p) => p.phase === title)!;

describe("runProgress", () => {
  it("counts the current wave's items through each phase, and single calls for the wave steps", () => {
    const progress = runProgress(twoWaves().run());
    expect(progress.wave).toBe(2);
    expect(progress.maxWaves).toBe(3);
    // Bootstrap ran once for the run, and wave 2's census is done.
    expect(phase(progress, "Bootstrap")).toMatchObject({ wave: 0, current: 1, total: 1, status: "completed" });
    expect(phase(progress, "Census")).toMatchObject({ wave: 2, current: 1, total: 1, status: "completed" });
    // mp2-df is continued: its research is reused, so only ccsd-t needs one, and it is still running.
    expect(phase(progress, "Research")).toMatchObject({ current: 1, total: 2, status: "running", unit: "items" });
    // mp2-df is already optimizing, so it is past Implement, Port and Verify; ccsd-t is not.
    for (const title of ["Implement", "Port", "Verify"]) expect(phase(progress, title)).toMatchObject({ current: 1, total: 2, status: "pending" });
    expect(phase(progress, "Optimize")).toMatchObject({ current: 0, total: 2, status: "running" });
    expect(phase(progress, "Simplify")).toMatchObject({ current: 0, total: 2, status: "pending" });
    // Wave 2 has not delivered yet: wave 1's deliver does not count for it.
    expect(phase(progress, "Deliver")).toMatchObject({ wave: 2, current: 0, total: 1, status: "pending" });
    // Per item: the steps it is through, and its own calls (wave 1's do not count for wave 2).
    const mp2 = progress.items.find((i) => i.slug === "mp2-df" && i.wave === 2)!;
    expect(mp2.through).toEqual(["Research", "Implement", "Port", "Verify", "Review"]);
    expect(mp2.calls).toEqual([21]);
    expect(progress.items.find((i) => i.slug === "ccsd-t")!.through).toEqual([]);
    expect(progress.items.find((i) => i.slug === "mp2-df" && i.wave === 1)!.calls).toEqual([4, 6, 8, 10, 12, 13, 15]);
    // Each call is placed by its label, not by the phase option it may lack.
    expect(progress.calls.find((c) => c.seq === 17)).toEqual({ seq: 17, phase: "Cleanup", wave: 1 });
    expect(progress.calls.find((c) => c.seq === 19)).toEqual({ seq: 19, phase: "Census", wave: 2 });
    expect(progress.calls.find((c) => c.seq === 14)).toEqual({ seq: 14, phase: "Simplify", wave: 1, item: "rhf-gradient" });
  });

  it("does not count an item through Port or Optimize while more rounds can follow", () => {
    const b = builder();
    b.call("census-w1", undefined);
    b.log("census w1: one (gaps 3, taking eri)");
    b.call("research-eri", "Research");
    b.call("impl-eri", "Implement");
    b.call("port-eri-cuda", "Port");
    b.call("optimize-eri-1", "Optimize");
    const between = runProgress(b.run());
    // Its Port is behind it (a later step started); Optimize round 1 ended, but round 2 may follow.
    expect(phase(between, "Port")).toMatchObject({ current: 1, total: 1, status: "completed" });
    expect(phase(between, "Optimize")).toMatchObject({ current: 0, total: 1 });
    b.call("simplify-eri", "Simplify");
    const after = runProgress(b.run());
    expect(phase(after, "Optimize")).toMatchObject({ current: 1, total: 1, status: "completed" });
    expect(phase(after, "Simplify")).toMatchObject({ current: 1, total: 1, status: "completed" });
  });

  it("places the verifier, repair, confirm and retro calls, and keeps Verify open while a repair may follow", () => {
    const b = builder();
    b.call("bootstrap", "Bootstrap");
    b.call("verifier", "Verifier");
    b.call("census-w1", "Census");
    b.log("census w1: one (gaps 3, taking eri)");
    for (const label of ["research-eri", "impl-eri", "verify-eri", "repair-eri-1", "verify-eri-r1"]) b.call(label, undefined);
    const mid = runProgress(b.run());
    expect(phase(mid, "Verifier")).toMatchObject({ wave: 0, current: 1, total: 1, status: "completed" });
    expect(phase(mid, "Verify")).toMatchObject({ current: 0, total: 1 });
    expect(mid.calls.find((c) => c.seq === 7)).toEqual({ seq: 7, phase: "Verify", wave: 1, item: "eri" });
    b.call("simplify-eri", undefined);
    b.call("confirm-eri", undefined);
    b.log("eri: green (cpu 1.40x faster than oracle)");
    b.call("retro-w1", undefined);
    const after = runProgress(b.run({ status: "completed", value: { landed: [], handed_over: [{ slug: "eri" }] } }));
    expect(phase(after, "Verify")).toMatchObject({ current: 1, total: 1, status: "completed" });
    expect(phase(after, "Retro")).toMatchObject({ wave: 1, current: 1, total: 1 });
    expect(after.calls.find((c) => c.seq === 10)).toMatchObject({ phase: "Simplify", item: "eri" });
    expect(after.items[0]!.final).toBe("unfinished");
  });

  it("counts an item that stopped early once its verdict is logged", () => {
    const b = builder();
    b.call("census-w1", undefined);
    b.log("census w1: one (gaps 1, taking ccsd-t)");
    b.call("research-ccsd-t", "Research");
    const before = runProgress(b.run());
    expect(phase(before, "Implement")).toMatchObject({ current: 0, total: 1 });
    b.log("ccsd-t: research blocked: the oracle has no CUDA path");
    const after = runProgress(b.run());
    for (const title of ["Research", "Implement", "Port", "Verify", "Optimize", "Simplify"]) expect(phase(after, title)).toMatchObject({ current: 1, total: 1 });
    expect(after.items).toEqual([expect.objectContaining({ slug: "ccsd-t", wave: 1, verdict: "blocked", note: "research blocked: the oracle has no CUDA path" })]);
  });

  it("reads each item's verdict, its speed against the oracle per backend and what it needed", () => {
    const { items } = runProgress(twoWaves().run());
    const rhf = items.find((i) => i.slug === "rhf-gradient" && i.wave === 1)!;
    expect(rhf.verdict).toBe("green");
    expect(rhf.speeds).toEqual([
      { backend: "cpu", ratio: 1.4, than: "oracle" },
      { backend: "cuda", ratio: 2.21, than: "cpu" },
      { backend: "cuda", ratio: 3.1, than: "oracle" },
    ]);
    expect(rhf.needs).toEqual({ cpu: 1.2, cuda: 3 });
    const mp2 = items.find((i) => i.slug === "mp2-df" && i.wave === 1)!;
    expect(mp2).toMatchObject({ verdict: "continuing", attempt: 1 });
    // "1.25x slower" is a ratio below one.
    expect(mp2.speeds).toEqual([{ backend: "cpu", ratio: 0.8, than: "oracle" }]);
    const again = items.find((i) => i.slug === "mp2-df" && i.wave === 2)!;
    expect(again.continued).toBe(true);
    expect(again.verdict).toBeUndefined();
  });

  it("takes the final word on each item from the run's result", () => {
    const b = twoWaves();
    const done = runProgress(b.run({ status: "completed", value: { landed: ["rhf-gradient"], blocked: [{ slug: "ccsd-t", wave: 2, why: "x" }], unfinished: [{ slug: "mp2-df" }] } }));
    expect(done.items.find((i) => i.slug === "rhf-gradient")?.final).toBe("landed");
    expect(done.items.find((i) => i.slug === "ccsd-t")?.final).toBe("blocked");
    expect(done.items.find((i) => i.slug === "mp2-df" && i.wave === 2)?.final).toBe("unfinished");
    // A finished run leaves no phase running: what never ran is skipped, what was cut off failed.
    expect(done.phases.every((p) => p.status !== "running")).toBe(true);
    const cut = runProgress(b.run({ status: "error" }));
    expect(phase(cut, "Research").status).toBe("failed");
    expect(phase(cut, "Deliver").status).toBe("skipped");
  });

  it("reports nothing per item before the first census", () => {
    const b = builder();
    b.call("bootstrap", undefined, "running");
    const progress = runProgress(b.run());
    expect(progress.wave).toBe(0);
    expect(phase(progress, "Bootstrap")).toMatchObject({ current: 0, total: 1, status: "running" });
    expect(phase(progress, "Implement")).toMatchObject({ current: 0, total: 0, status: "pending" });
  });

  it("counts a run with a continuous pool over every item it took, not per wave", () => {
    const b = builder();
    b.call("bootstrap", undefined);
    b.log("target molpy, merge into dev, backends cpu (local), agents 20, census rounds ≤ 100");
    b.call("census-w1", "Census");
    b.log("census w1: plenty (gaps 90, taking rdf, msd)");
    b.call("research-rdf", "Research");
    b.call("research-msd", "Research");
    b.log("writing rdf: 1/20 places taken");
    b.call("impl-rdf", "Implement");
    b.call("census-w2", "Census");
    b.log("census w2: more (gaps 88, taking hexatic)");
    b.log("rdf: continues next (attempt 1/4): merge failed: conflict in mod.rs");
    b.log("writing rdf (attempt 2): 1/20 places taken");
    b.call("impl-rdf", "Implement", "running");
    b.log("writing msd: 2/20 places taken");
    b.call("impl-msd", "Implement");
    b.log("msd: green (cpu 2.00x faster than oracle)");
    b.call("deliver-w1", "Deliver");
    const progress = runProgress(b.run());
    expect(progress).toMatchObject({ wave: 2, maxWaves: 100, backends: [{ name: "cpu", where: "local" }] });
    expect(progress.items.map((item) => [item.slug, item.verdict, item.attempt])).toEqual([["rdf", undefined, 2], ["msd", "green", undefined], ["hexatic", undefined, undefined]]);
    const phase = (name: string) => progress.phases.find((entry) => entry.phase === name)!;
    expect(phase("Implement")).toMatchObject({ current: 1, total: 3, status: "running" });
    expect(phase("Census")).toMatchObject({ current: 2, total: 2, unit: "calls" });
    expect(phase("Deliver")).toMatchObject({ current: 1, total: 1 });
    // Both attempts belong to the one item.
    expect(progress.items[0]!.calls).toHaveLength(3);
  });
});
