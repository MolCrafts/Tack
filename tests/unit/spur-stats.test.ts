/** `tack spur stats` and `report`: where a run's time went. */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, type Fact, noFacts } from "../../packages/spur/src/facts.ts";
import type { RunView } from "../../packages/spur/src/runs.ts";
import { cost } from "../../packages/spur/src/cost.ts";
import { placesUse } from "../../packages/spur/src/limit.ts";
import { chainOf, pace } from "../../packages/spur/src/pace.ts";
import { pulse } from "../../packages/spur/src/pulse.ts";
import { machineLoad, readLoad } from "../../packages/spur/src/load.ts";
import { renderReport, runReport, table } from "../../packages/spur/src/report.ts";
import { renderStats, runStats, together } from "../../packages/spur/src/stats.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 0, minute)).toISOString();

const factsOf = (said: [minute: number, fact: Fact][]) => {
  const facts = noFacts();
  for (const [minute, fact] of said) apply(facts, fact, at(minute));
  return facts;
};
const item = (slug: string, state: "queued" | "writing" | "green" | "merged" | "blocked" | "later", more = {}): Fact => ({ fact: "item", slug, state, ...more });
/** The item a label names, as the loop says it with every call. */
const itemOf = (label: string) => (label.startsWith("census") || label.startsWith("deliver") ? {} : { item: label.replace(/^[a-z]+-/, "").replace(/-(?:r\d+|cuda)$/, "") });

describe("spur run statistics", () => {
  it("says in one line how many agents work, what was merged how fast, and what waits", () => {
    const call = (seq: number, label: string, from: number, to?: number) => ({ seq, label, ...itemOf(label), childId: `c${seq}`, startedAt: at(from), ...(to !== undefined && { endedAt: at(to) }), outcome: to === undefined ? ("running" as const) : ("completed" as const) });
    const run: RunView = {
      id: "r", name: "spur", description: "", phases: [], status: "running", startedAt: at(0), lines: [],
      agents: [call(1, "impl-a", 0, 10), call(2, "impl-b", 0, 50), call(3, "impl-c", 40)],
      facts: factsOf([[0, item("a", "queued")], [20, item("a", "merged")], [55, item("b", "merged")], [58, item("d", "green")], [59, item("e", "blocked")], [59, item("f", "later")]]),
    };
    expect(pulse(run, 64, 15, { running: 4, queued: 16 }, Date.parse(at(60)))).toBe(
      "report: 1 of 64 agents at work (1.3 on average in the last 15 min); 2 merged in 1 h, 1 in the last 15 min (2 per hour); 1 wait for the merge, 0 for a place, 0 for something else; 1 left to another run or for later; 1 blocked; jobs: 4 running, 16 waiting for a machine; limited by the supply of work: places stood empty (92% of the places' time)",
    );
  });

  it("names the machines as the limit when agents wait for them, whatever the median wait is", () => {
    const run = (facts: [number, Fact][], busy = 10): RunView => ({
      id: "r", name: "spur", description: "", phases: [], status: "running", startedAt: at(0), lines: [], saved: { provider: "codex", sessionId: "s", cwd: "/", args: { agents: 10 } },
      agents: Array.from({ length: busy }, (_, seq) => ({ seq, label: `impl-i${seq}`, item: `i${seq}`, childId: `c${seq}`, startedAt: at(0), outcome: "running" as const })),
      facts: factsOf(facts),
    });
    const of = (view: RunView, from = 0) => placesUse(view, Date.parse(at(from)), Date.parse(at(60)))!;
    // For half of the time four of ten waited: a fifth of all agent time.
    const queue = of(run([[0, { fact: "jobs", running: 5, queued: 4 }], [30, { fact: "jobs", running: 5, queued: 0 }]]));
    expect(queue.queued).toBeCloseTo(0.2);
    expect(queue.running).toBeCloseTo(0.5);
    expect(queue.limit).toMatch(/^the compute machines: .* \(20% of the places' time\)$/);
    // Later on nobody waits any more.
    expect(of(run([[0, { fact: "jobs", running: 5, queued: 4 }], [30, { fact: "jobs", running: 5, queued: 0 }]]), 30).limit).toMatch(/^the work itself/);
    const held = of(run([[0, { fact: "places", size: 5 }]], 5));
    expect(held.held).toBeCloseTo(0.5);
    expect(held.empty).toBeCloseTo(0);
    expect(held.limit).toMatch(/^the model service/);
    expect(of(run([[0, { fact: "waiting", slug: "x", path: "src/a.rs" }]], 5)).limit).toMatch(/^the supply of work: places stood empty, and 1 items wait for a file/);
    const text = renderReport(runReport(run([[0, { fact: "jobs", running: 5, queued: 4 }], [5, { fact: "outside", commits: [{ commit: "0123456789abc", author: "Ann", subject: "hotfix" }] }]]), [], 30, Date.parse(at(60))), "spur r");
    expect(text).toContain("Limited by the compute machines");
    expect(text).toContain("  012345678 Ann: hotfix");
    // Of several runs together no place count is known.
    expect(runReport(together([run([]), run([])]), [], 30, Date.parse(at(60))).use).toBeUndefined();
  });

  it("counts a run that was carried on as one, and says what its open items wait for and since when", () => {
    const call = (seq: number, label: string, from: number, to?: number) => ({ seq, label, ...itemOf(label), childId: `c${seq}`, startedAt: at(from), ...(to !== undefined && { endedAt: at(to) }), outcome: to === undefined ? ("running" as const) : ("completed" as const) });
    const base = { name: "spur", description: "", phases: [], lines: [], saved: { provider: "codex", sessionId: "s", cwd: "/", args: { agents: 4 } } };
    const first: RunView = {
      ...base, id: "first", status: "cancelled", startedAt: at(0), endedAt: at(60), resumedAs: "second",
      agents: [call(1, "impl-a", 0, 60), call(2, "impl-b", 0, 30)],
      facts: factsOf([[10, item("a", "merged")], [30, item("b", "merged")], [5, item("c", "queued")], [50, item("d", "writing")]]),
    };
    const second: RunView = {
      ...base, id: "second", status: "running", startedAt: at(90),
      agents: [call(1, "impl-e", 90)],
      facts: factsOf([
        [90, item("a", "merged", { earlier: true })], [90, item("b", "queued")], [90, item("c", "queued")], [91, { fact: "waiting", slug: "c", path: "src/mod.rs" }],
        [90, item("d", "green")], [90, item("e", "writing")], [100, item("f", "merged")],
      ]),
    };
    const other: RunView = { ...base, id: "other", status: "completed", startedAt: at(0), endedAt: at(9), agents: [] };
    const chain = chainOf({ list: () => [second, other, first] }, second);
    expect(chain.map((run) => run.id)).toEqual(["first", "second"]);
    const now = pace(chain, Date.parse(at(120)));
    // b was taken out again: a and f are left, over the hour and a half the run was going.
    expect(now.merged).toEqual({ total: 2, lastHour: 1, perHour: 1.3, hours: 1.5 });
    expect(now.agents).toEqual({ now: 1, places: 4, lastHour: 0.5 });
    expect(now).toMatchObject({ restarts: 1, sliceMin: 5 });
    expect(now.slices).toHaveLength(24);
    expect([now.slices[0], now.slices[2], now.slices[6], now.slices[13], now.slices[20]]).toEqual([{ agents: 2, merged: 0 }, { agents: 2, merged: 1 }, { agents: 1, merged: 0 }, { agents: 0, merged: 0 }, { agents: 1, merged: 1 }]);
    expect(now.waiting).toEqual([
      { why: "A free agent", items: [{ slug: "b", since: at(90) }] },
      // It has waited since the first part.
      { why: "A file another item is changing", items: [{ slug: "c", since: at(5), for: "src/mod.rs" }] },
      { why: "The merge", items: [{ slug: "d", since: at(90) }] },
    ]);
    // Once it is over nobody works on what was in work.
    expect(pace([{ ...second, status: "cancelled", endedAt: at(120) }]).waiting.map((one) => one.why)).toContain("In work when it ended");
  });

  it("says what a merged item costs step by step, and what was cut off or done again", () => {
    const call = (childId: string, label: string, phase: string, from: number, to: number, more = {}) => ({ seq: from, label, phase, ...itemOf(label), childId, startedAt: at(from), endedAt: at(to), outcome: "completed" as const, tokens: { input: 1000 * (to - from), cached: 900 * (to - from), output: 0 }, ...more });
    const base = { name: "spur", description: "", phases: [], lines: [], saved: { provider: "codex", sessionId: "s", cwd: "/" } };
    const first: RunView = {
      ...base, id: "first", status: "error", startedAt: at(0), endedAt: at(20), resumedAs: "second", facts: noFacts(),
      // One conversation goes on after the stop, the other does not.
      agents: [call("a1", "impl-a", "Implement", 0, 20, { outcome: "cancelled" }), call("b1", "impl-b", "Implement", 10, 20, { outcome: "cancelled" })],
    };
    const second: RunView = {
      ...base, id: "second", status: "running", startedAt: at(30), facts: factsOf([[59, item("a", "merged")], [59, item("b", "merged")], [59, item("c", "writing")]]),
      agents: [
        call("a1", "impl-a", "Implement", 30, 34),
        call("b2", "impl-b", "Implement", 30, 36),
        call("b3", "optimize-b", "Optimize", 36, 40, { redo: "slow" }),
        call("a2", "recheck-a", "Verify", 40, 42),
        call("m", "merge-b", "Deliver", 42, 44, { redo: "failed" }),
        call("c1", "impl-c", "Implement", 40, 50, { redo: "failed" }),
      ],
    };
    const all = cost([first, second], Date.parse(at(60)));
    expect(all.steps).toEqual([
      { step: "Implement", minutes: 15, tokens: 15000 },
      { step: "Optimize", minutes: 2, tokens: 2000 },
      { step: "Verify", minutes: 1, tokens: 1000 },
      { step: "Merge", minutes: 1, tokens: 1000 },
    ]);
    expect(all).toMatchObject({ items: 2, minutes: 19, tokens: 19000, spent: { first: 32, cut: 10, slow: 4, failed: 10, repair: 2 } });
    expect(all.cached).toBeCloseTo(0.9);
    expect(cost([first], Date.parse(at(20)))).toMatchObject({ items: 0, minutes: 0, spent: { cut: 30 } });

    // Real providers generate a fresh childId on restart while keeping the same thread/conversation id.
    const resumedFirst: RunView = {
      ...first,
      agents: [call("uuid-1", "impl-a", "Implement", 0, 20, { outcome: "cancelled", conversation: "thr-a" })],
    };
    const resumedSecond: RunView = {
      ...base,
      id: "second-thr",
      status: "completed",
      startedAt: at(30),
      endedAt: at(40),
      facts: factsOf([[40, item("a", "merged")]]),
      agents: [call("uuid-2", "impl-a", "Implement", 30, 35, { conversation: "thr-a" })],
    };
    expect(cost([resumedFirst, resumedSecond], Date.parse(at(40)))).toMatchObject({ items: 1, minutes: 25, spent: { first: 25, cut: 0 } });

    // Answering a parked item clears `asks` once it moves back to queued/writing.
    const answered = factsOf([
      [1, { fact: "item", slug: "x", state: "parked", asks: true, note: "pick one" }],
      [2, { fact: "item", slug: "x", state: "queued", note: undefined }],
    ]);
    expect(answered.items.x).toMatchObject({ state: "queued" });
    expect(answered.items.x!.asks).toBeUndefined();
  });

  it("reports agents at once, time per step, and what items waited for", () => {
    const call = (seq: number, label: string, from: number, to?: number, outcome: "completed" | "failed" = "completed") => ({ seq, label, ...itemOf(label), childId: `c${seq}`, startedAt: at(from), ...(to !== undefined && { endedAt: at(to) }), outcome: to === undefined ? ("running" as const) : outcome });
    const run: RunView = {
      id: "r", name: "spur", description: "", phases: [], status: "running", startedAt: at(0),
      agents: [call(1, "impl-a", 0, 10), call(2, "impl-b", 0, 20, "failed"), call(3, "verify-a", 10, 14), call(4, "deliver-w1", 14, 20), call(5, "impl-c", 20)],
      lines: [],
      facts: factsOf([
        [2, { fact: "waiting", slug: "c", path: "src/mod.rs" }], [3, { fact: "waiting", slug: "d", path: "src/mod.rs" }],
        [14, item("a", "green")], [20, item("a", "merged")], [20, item("c", "writing")],
      ]),
    };
    const stats = runStats(run, Date.parse(at(30)));
    expect(stats.agents).toEqual({ started: 5, failed: 1, average: 1.7, lastHour: 1.7, callMin: 10, peak: 2, now: 1 });
    expect(stats.items).toEqual({ merged: 1, mergedPerHour: 2, retries: 0 });
    expect(stats.steps[0]).toMatchObject({ step: "impl", calls: 3, running: 1, failed: 1, totalMin: 40 });
    expect(stats.files).toMatchObject({ count: 2, still: 1, totalMin: 45, hot: [{ path: "src/mod.rs", items: 2 }] });
    expect(stats.merge).toMatchObject({ count: 1, medianMin: 6 });
    expect(renderStats(stats)).toContain("waiting now 1");
  });

  it("adds up what each feature cost its agents, every attempt included, and what the run cost per feature", () => {
    const call = (label: string, from: number, to?: number) => ({ seq: 0, label, ...itemOf(label), childId: label, startedAt: at(from), ...(to !== undefined && { endedAt: at(to) }), outcome: to === undefined ? ("running" as const) : ("completed" as const) });
    const run: RunView = {
      id: "r", name: "spur", description: "", phases: [], status: "running", startedAt: at(0),
      agents: [
        call("census-w1", 0, 5),
        call("research-pair", 5, 10), call("impl-pair", 10, 30), call("verify-pair-r1", 30, 35), call("review-pair", 35, 38), call("impl-pair", 38, 45),
        call("research-pair-dpd", 5, 15), call("impl-pair-dpd", 15, 45), call("port-pair-dpd-cuda", 45, 55),
        call("impl-kept", 20), call("deliver-w1", 55, 60),
      ],
      lines: [],
      facts: factsOf([[60, item("pair", "merged")], [60, item("pair-dpd", "merged")]]),
    };
    const { features } = runStats(run, Date.parse(at(60)));
    // pair-dpd is not counted as an attempt of pair.
    expect(features.merged).toEqual([{ slug: "pair-dpd", agentMin: 50, agents: 3, elapsedMin: 55 }, { slug: "pair", agentMin: 40, agents: 5, elapsedMin: 55 }]);
    expect(features).toMatchObject({ averageAgentMin: 45, averageAgents: 4, averageElapsedMin: 55, allInAgentMin: 70, unfinished: { items: 1, agentMin: 40 } });
    expect(renderStats(runStats(run, Date.parse(at(60))))).toContain("agent time per feature: 45 min on average");
    // Two runs side by side, with items of the same names: twice the agents at once, twice the features.
    const other = { ...run, id: "s" };
    const both = runStats(together([run, other]), Date.parse(at(60)));
    expect(both.agents.average).toBeCloseTo(2 * runStats(run, Date.parse(at(60))).agents.average, 0);
    expect(both.items.merged).toBe(4);
  });
});

describe("spur report", () => {
  const call = (label: string, from: number, to?: number) => ({ seq: 0, label, ...itemOf(label), childId: label, startedAt: at(from), ...(to !== undefined && { endedAt: at(to) }), outcome: to === undefined ? ("running" as const) : ("completed" as const) });
  const run: RunView = {
    id: "r", name: "spur", description: "", phases: [], status: "running", startedAt: at(0),
    agents: [call("impl-a", 0, 30), call("impl-b", 30, 110), call("impl-c", 60), call("research-d", 100, 110), call("impl-e", 0, 10)],
    lines: [],
    facts: factsOf([
      [0, { fact: "setup", backends: [], areas: [{ id: "A", name: "force fields" }, { id: "H", name: "molecular DFT" }] }],
      ...([["a", "A", ["cpu", "cuda"]], ["b", "H", ["cuda"]], ["c", "H", ["cpu"]], ["d", "H", ["cpu"]], ["e", "A", ["cpu"]]] as const).map(([slug, area, backends]) => [0, item(slug, "queued", { area, backends })] as [number, Fact]),
      [10, item("e", "blocked", { note: "research blocked: no reference" })], [40, item("a", "merged")], [110, item("b", "merged")],
    ]),
  };
  const gpu = (minute: number, machine: string, busy: number) => JSON.stringify({ at: at(minute), kind: "gpu", machine, units: 1, busy, seconds: 1800 });

  it("sets the last stretch beside the whole run, and counts each area", () => {
    const report = runReport(run, [], 60, Date.parse(at(120)));
    expect(report.recent.agents).toMatchObject({ average: 2, peak: 3, now: 1 });
    // b merged in the last hour, and counts with all of its work, also what came before.
    expect(report.recent.features).toMatchObject({ averageAgentMin: 80, averageElapsedMin: 80 });
    expect(report.whole.items.merged).toBe(2);
    expect(report.recent.items).toMatchObject({ merged: 1, mergedPerHour: 1 });
    expect(report.areas).toEqual([
      { id: "A", name: "force fields", working: 0, waiting: 0, merged: 1, mergedRecently: 0, agentMin: 30, backends: { cpu: 1, cuda: 1 } },
      { id: "H", name: "molecular DFT", working: 1, waiting: 1, merged: 1, mergedRecently: 1, agentMin: 80, backends: { cuda: 1 } },
    ]);
    const text = renderReport(report, "spur r");
    expect(text).toContain("CPU and GPU load");
    for (const block of text.split("\n").filter((line) => line.startsWith("│") || line.startsWith("├"))) expect(block.endsWith("│") || block.endsWith("┤")).toBe(true);
  });

  it("reads load samples: how busy a machine was, and how many GPUs were in use", () => {
    const dir = mkdtempSync(join(tmpdir(), "load-"));
    writeFileSync(join(dir, "gpu.jsonl"), [gpu(90, "5090", 20), gpu(90, "5090", 60), gpu(120, "5090", 100), gpu(10, "5090", 0), "{broken", '{"kind":"gpu"}', ""].join("\n"));
    writeFileSync(join(dir, "cpu.jsonl"), JSON.stringify({ at: at(100), kind: "cpu", machine: "box", units: 751, busy: 40, seconds: 60 }));
    const samples = readLoad(dir);
    expect(samples).toHaveLength(5);
    expect(machineLoad(samples, Date.parse(at(60)), Date.parse(at(120)))).toEqual([{ kind: "cpu", machine: "box", units: 751, busy: 40, peak: 40 }, { kind: "gpu", machine: "5090", units: 1.5, busy: 60, peak: 100 }]);
    expect(renderReport(runReport(run, samples, 60, Date.parse(at(120))), "t")).toContain("CPU busy, box (751 threads)");
    expect(readLoad(join(dir, "none"))).toEqual([]);
  });

  it("draws a table whose lines are equally long", () => {
    expect(new Set(table(["", "n"], [["long name", "1"], null, ["b", "1000"]]).split("\n").map((line) => line.length)).size).toBe(1);
  });
});
