/**
 * How far an autodev run has come: what the loop reported about its items,
 * and its agent calls. Each journal phase task gets a progress, in items
 * through that phase or in calls.
 */
import { describe, expect, it } from "@rstest/core";
import { apply, type Fact, type ItemState, noFacts } from "../../packages/autodev/src/facts.ts";
import { runProgress } from "../../packages/autodev/src/progress.ts";
import { runReport } from "../../packages/autodev/src/report.ts";
import { type RunAgent, RunBoard, type RunView } from "../../packages/autodev/src/runs.ts";
import { board, buildAutodevModel } from "../../packages/autodev/client/model.ts";
import { happy, ITEM, runAutodev } from "../autodev-loop.ts";

const PHASES = ["Bootstrap", "Verifier", "Census", "Research", "Implement", "Port", "Review", "Simplify", "Optimize", "Verify", "Deliver", "Retro", "Ledger"].map((title) => ({ title }));

function builder() {
  let clock = 0;
  const at = () => new Date(Date.UTC(2026, 11, 13, 10, 0, clock++)).toISOString();
  const agents: RunAgent[] = [];
  const facts = noFacts();
  const say = (fact: Fact) => apply(facts, fact, at());
  return {
    say,
    item: (slug: string, state: ItemState, more = {}) => say({ fact: "item", slug, state, ...more }),
    call(phase: string, item?: string, outcome: RunAgent["outcome"] = "completed") {
      const startedAt = at();
      agents.push({ seq: agents.length + 1, label: `${phase}-${item}`, phase, ...(item && { item }), childId: `c${agents.length}`, outcome, startedAt, ...(outcome !== "running" && { endedAt: at() }) });
    },
    run(extra: Partial<RunView> = {}): RunView {
      return { id: "r1", name: "autodev", description: "", phases: PHASES, status: "running", agents, lines: [], facts, startedAt: at(), ...extra };
    },
  };
}

const phase = (progress: ReturnType<typeof runProgress>, title: string) => progress.phases.find((p) => p.phase === title)!;
const of = (progress: ReturnType<typeof runProgress>, slug: string) => progress.items.find((item) => item.slug === slug)!;

describe("runProgress", () => {
  it("counts the items through each step, and the calls of what serves the whole run", () => {
    const b = builder();
    b.call("Bootstrap");
    b.say({ fact: "setup", backends: [{ name: "cpu", where: "local" }], areas: [], maxRounds: 100 });
    b.say({ fact: "census", round: 1 });
    b.call("Census");
    for (const slug of ["rdf", "msd"]) b.item(slug, "queued", { round: 1 });
    b.call("Research", "rdf");
    b.call("Research", "msd", "running");
    b.item("rdf", "writing");
    b.call("Implement", "rdf");
    b.call("Review", "rdf", "running");
    const progress = runProgress(b.run());
    expect(progress).toMatchObject({ wave: 1, maxWaves: 100, backends: [{ name: "cpu", where: "local" }] });
    expect(phase(progress, "Bootstrap")).toMatchObject({ wave: 0, current: 1, total: 1, status: "completed" });
    expect(phase(progress, "Census")).toMatchObject({ wave: 1, current: 1, total: 1, unit: "calls", status: "completed" });
    expect(phase(progress, "Research")).toMatchObject({ current: 1, total: 2, unit: "items", status: "running" });
    expect(of(progress, "rdf").through).toEqual(["Research", "Implement", "Port"]);
    expect(of(progress, "msd").through).toEqual([]);
    expect(phase(progress, "Deliver")).toMatchObject({ current: 0, total: 0, status: "pending" });
  });

  it("does not count an item through a step that may come again before a later one started", () => {
    const b = builder();
    b.item("eri", "writing");
    b.call("Implement", "eri");
    b.call("Optimize", "eri");
    expect(phase(runProgress(b.run()), "Optimize")).toMatchObject({ current: 0, total: 1 });
    b.call("Verify", "eri");
    const after = runProgress(b.run());
    expect(phase(after, "Optimize")).toMatchObject({ current: 1, total: 1, status: "completed" });
    // It may be repaired and verified again until the item is merged.
    expect(phase(after, "Verify")).toMatchObject({ current: 0, total: 1 });
  });

  it("starts over with the item's next attempt", () => {
    const b = builder();
    b.item("eri", "writing");
    for (const step of ["Implement", "Port", "Verify", "Simplify"]) b.call(step, "eri");
    b.item("eri", "again", { note: "simplify: lint" });
    expect(of(runProgress(b.run()), "eri")).toMatchObject({ state: "again", note: "simplify: lint" });
    b.item("eri", "writing", { attempt: 2, note: undefined });
    b.call("Implement", "eri", "running");
    expect(of(runProgress(b.run()), "eri")).toMatchObject({ state: "writing", attempt: 2, note: undefined, through: ["Research"] });
  });

  it("says what became of each item when the run ended, and leaves no phase running", () => {
    const b = builder();
    for (const [slug, state] of [["a", "merged"], ["b", "blocked"], ["c", "handed_over"], ["d", "writing"], ["e", "again"]] as const) b.item(slug, state);
    b.call("Research", "d", "running");
    const cut = runProgress(b.run({ status: "error" }));
    expect(cut.items.map((item) => item.state)).toEqual(["merged", "blocked", "handed_over", "unfinished", "unfinished"]);
    expect(phase(cut, "Research").status).toBe("failed");
    expect(phase(cut, "Deliver").status).toBe("skipped");
  });

  it("reports no items for a run that said nothing about itself", () => {
    const b = builder();
    b.call("Bootstrap", undefined, "running");
    const progress = runProgress(b.run({ facts: undefined }));
    expect(progress).toMatchObject({ wave: 0, items: [] });
    expect(phase(progress, "Bootstrap")).toMatchObject({ current: 0, total: 1, status: "running" });
  });

  it("takes a fraction of a second for thousands of calls", () => {
    const b = builder();
    for (let i = 0; i < 400; i += 1) {
      b.item(`some-item-${i}`, "writing");
      for (const step of ["Research", "Implement", "Port", "Verify", "Review", "Simplify", "Simplify"]) b.call(step, `some-item-${i}`);
      if (i % 2) b.item(`some-item-${i}`, "merged");
    }
    const run = b.run();
    const from = performance.now();
    runProgress(run);
    // It runs on every event of the run, in the process that serves all agents; once this took a minute.
    expect(performance.now() - from).toBeLessThan(250);
  });
});

describe("what the loop reports about itself", () => {
  it("follows an item through a repair to its merge, with its area, speeds and what it needed", async () => {
    const problem = { title: "odd electrons", kind: "bug", where: "f:1", evidence: "$ run\nnan", expected: "E", pre_existing: false };
    const run = await runAutodev({ areas: [{ id: "H", name: "Hartree-Fock" }], optimize_rounds: 0, max_waves: null }, happy({ review: () => ({ summary: "", problems: [problem], suggestions: [] }) }, [{ ...ITEM, area: "H" }]));
    expect(run.facts).toMatchObject({ areas: [{ id: "H", name: "Hartree-Fock" }], backends: [{ name: "cpu", where: "remote" }, { name: "cuda", where: "remote" }], round: 2 });
    expect(run.facts.maxRounds).toBeUndefined();
    expect(run.facts.items["df-mp2"]).toMatchObject({
      state: "merged", area: "H", round: 1, attempt: 1, needs: { cpu: 1.2, cuda: 1.2 },
      speeds: [{ backend: "cpu", ratio: 2, than: "oracle" }, { backend: "cuda", ratio: 4, than: "cpu" }, { backend: "cuda", ratio: 8, than: "oracle" }],
    });
    expect(run.facts.waits).toMatchObject([{ kind: "merge", slug: "df-mp2" }]);
    // Every call says which item it works for, so no label has to be read.
    expect([...new Set(run.calls.filter((call) => call.opts.item === undefined).map((call) => call.opts.phase))].sort()).toEqual(["Bootstrap", "Census", "Deliver", "Ledger", "Retro", "Verifier"]);
  });

  it("keeps the set-up and every item however many lines the run logs", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const board = new RunBoard();
    board.listen({ on: (event: string, listener: (...args: unknown[]) => void) => (listeners.set(event, listener), () => undefined) } as never);
    const info = { id: "r", meta: { name: "autodev", description: "", phases: PHASES } };
    const emit = (event: string, ...args: unknown[]) => listeners.get(`workflow/${event}`)!(info, ...args);
    emit("start");
    emit("fact", { fact: "setup", backends: [], areas: [{ id: "H", name: "DFT" }] });
    for (let i = 0; i < 500; i += 1) emit("fact", { fact: "item", slug: `i${i}`, state: "merged", area: "H" });
    for (let i = 0; i < 5000; i += 1) emit("log", `line ${i}`);
    const run = board.get("r")!;
    expect(run.lines.length).toBeLessThan(5000);
    expect(runReport(run, [], 60)).toMatchObject({ whole: { items: { merged: 500 } }, areas: [{ id: "H", merged: 500, waiting: 0 }] });
  });
});

describe("the panel", () => {
  it("calls what is verified To merge, and what is in the target branch Merged", () => {
    const item = (slug: string, state: ItemState) => ({ slug, state, backends: [], round: 1, since: "2026-12-28T00:00:00Z", attempt: 1, speeds: [], needs: {} });
    const facts = { ...noFacts(), items: { a: item("a", "green"), b: item("b", "merged") } };
    const progress = { wave: 1, backends: [], phases: [], items: Object.values(facts.items).map((one) => ({ ...one, through: [] })) } as never;
    const model = buildAutodevModel({ status: "running", agents: [], progress, facts }, board(progress, []).items);
    expect(model.stages.filter(({ items }) => items.length > 0).map(({ name, items }) => [name, items.map(({ slug }) => slug)])).toEqual([["To merge", ["a"]], ["Merged", ["b"]]]);
    expect(model.counts.merged).toBe(1);
  });
});
