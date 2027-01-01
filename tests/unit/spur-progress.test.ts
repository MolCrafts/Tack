/**
 * How far a spur run has come: what the loop reported about its items,
 * and its agent calls. Each journal phase task gets a progress, in items
 * through that phase or in calls.
 */
import { describe, expect, it } from "@rstest/core";
import { apply, type Fact, type ItemFact, type ItemState, noFacts, type RunFacts } from "../../packages/spur/src/facts.ts";
import { runProgress } from "../../packages/spur/src/progress.ts";
import { runReport } from "../../packages/spur/src/report.ts";
import { type RunAgent, RunBoard, type RunView } from "../../packages/spur/src/runs.ts";
import { badgeOf, buildSpurModel } from "../../packages/spur/client/model.ts";
import { happy, ITEM, REVIEWED, runSpur } from "../spur-loop.ts";

const PHASES = ["Census", "Lead", "Implement", "Review", "Deliver", "Chief", "Finish"].map((title) => ({ title }));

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
      return { id: "r1", name: "spur", description: "", phases: PHASES, status: "running", agents, lines: [], facts, startedAt: at(), ...extra };
    },
  };
}

const phase = (progress: ReturnType<typeof runProgress>, title: string) => progress.phases.find((p) => p.phase === title)!;
const of = (progress: ReturnType<typeof runProgress>, slug: string) => progress.items.find((item) => item.slug === slug)!;

describe("runProgress", () => {
  it("counts the items through each step, and the calls of what serves the whole run", () => {
    const b = builder();
    b.say({ fact: "setup", backends: [{ name: "cpu", where: "local" }], areas: [], maxRounds: 100 });
    b.say({ fact: "census", round: 1 });
    b.call("Census");
    for (const slug of ["rdf", "msd"]) b.item(slug, "queued", { round: 1 });
    for (const slug of ["rdf", "msd"]) b.item(slug, "writing");
    b.call("Lead", "rdf");
    b.call("Implement", "rdf");
    b.call("Implement", "msd", "running");
    b.call("Review", "rdf", "running");
    const progress = runProgress(b.run());
    expect(progress).toMatchObject({ wave: 1, maxWaves: 100, backends: [{ name: "cpu", where: "local" }] });
    expect(phase(progress, "Census")).toMatchObject({ wave: 1, current: 1, total: 1, unit: "calls" });
    expect(phase(progress, "Lead")).toMatchObject({ current: 1, total: 1, unit: "calls" });
    expect(phase(progress, "Implement")).toMatchObject({ current: 1, total: 2, unit: "items" });
    expect(of(progress, "rdf").through).toEqual(["Implement"]);
    expect(of(progress, "msd").through).toEqual([]);
    expect(phase(progress, "Deliver")).toMatchObject({ current: 0, total: 0 });
  });

  it("does not count an item through a step it goes back to: worker and reviewer take turns", () => {
    const b = builder();
    b.item("eri", "writing");
    b.call("Implement", "eri");
    expect(phase(runProgress(b.run()), "Implement")).toMatchObject({ current: 0, total: 1 });
    b.call("Review", "eri");
    const after = runProgress(b.run());
    expect(phase(after, "Implement")).toMatchObject({ current: 1, total: 1 });
    // It may be repaired and reviewed again until the item is merged.
    expect(phase(after, "Review")).toMatchObject({ current: 0, total: 1 });
    b.item("eri", "merged");
    expect(phase(runProgress(b.run()), "Review")).toMatchObject({ current: 1, total: 1 });
  });

  it("starts over with the item's next attempt", () => {
    const b = builder();
    b.item("eri", "writing");
    for (const step of ["Implement", "Review", "Implement", "Review"]) b.call(step, "eri");
    b.item("eri", "again", { note: "review: lint" });
    expect(of(runProgress(b.run()), "eri")).toMatchObject({ state: "again", note: "review: lint" });
    b.item("eri", "writing", { attempt: 2, note: undefined });
    b.call("Implement", "eri", "running");
    expect(of(runProgress(b.run()), "eri")).toMatchObject({ state: "writing", attempt: 2, note: undefined, through: [] });
  });

  it("says what became of each item when the run ended", () => {
    const b = builder();
    for (const [slug, state] of [["a", "merged"], ["b", "blocked"], ["c", "handed_over"], ["d", "writing"], ["e", "again"]] as const) b.item(slug, state);
    b.call("Implement", "d", "running");
    const cut = runProgress(b.run({ status: "error" }));
    expect(cut.items.map((item) => item.state)).toEqual(["merged", "blocked", "handed_over", "unfinished", "unfinished"]);
  });

  it("reports no items for a run that said nothing about itself", () => {
    const b = builder();
    b.call("Census", undefined, "running");
    const progress = runProgress(b.run({ facts: undefined }));
    expect(progress).toMatchObject({ wave: 0, items: [] });
    expect(phase(progress, "Census")).toMatchObject({ current: 0, total: 1 });
  });

  it("takes a fraction of a second for thousands of calls", () => {
    const b = builder();
    for (let i = 0; i < 400; i += 1) {
      b.item(`some-item-${i}`, "writing");
      for (const step of ["Implement", "Review", "Implement", "Review", "Implement", "Review", "Lead"]) b.call(step, `some-item-${i}`);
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
    const problem = { title: "odd electrons", kind: "broken", where: "f:1", evidence: "$ run\nnan", expected: "E" };
    let looks = 0;
    const run = await runSpur({ oracle: "pyscf", backends: ["cpu", "cuda"], areas: [{ id: "H", name: "Hartree-Fock" }], max_waves: null }, happy({ review: () => ({ ...REVIEWED, problems: (looks += 1) === 1 ? [problem] : [] }) }, [{ ...ITEM, area: "H" }]));
    expect(run.facts).toMatchObject({ areas: [{ id: "H", name: "Hartree-Fock" }], backends: [{ name: "cpu", where: "remote" }, { name: "cuda", where: "remote" }], round: 2 });
    expect(run.labels).toContain("repair-df-mp2-r1");
    expect(run.facts.maxRounds).toBeUndefined();
    expect(run.facts.items["df-mp2"]).toMatchObject({
      state: "merged", area: "H", round: 1, attempt: 1, needs: { cpu: 1.2, cuda: 1.2 },
      speeds: [{ backend: "cpu", ratio: 2, than: "oracle" }, { backend: "cuda", ratio: 4, than: "cpu" }, { backend: "cuda", ratio: 8, than: "oracle" }],
    });
    expect(run.facts.waits).toMatchObject([{ kind: "merge", slug: "df-mp2" }]);
    // Every call says which item it works for, so no label has to be read.
    expect([...new Set(run.calls.filter((call) => call.opts.item === undefined).map((call) => call.opts.phase))].sort()).toEqual(["Census", "Deliver", "Lead"]);
  });

  it("keeps the set-up and every item however many lines the run logs", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const board = new RunBoard();
    board.listen({ on: (event: string, listener: (...args: unknown[]) => void) => (listeners.set(event, listener), () => undefined) } as never);
    const info = { id: "r", meta: { name: "spur", description: "", phases: PHASES } };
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
    const model = buildSpurModel({ status: "running", phases: [], agents: [], facts, pace: { waiting: [] } });
    expect(model.stages.filter(({ items }) => items.length > 0).map(({ name, items }) => [name, items.map(({ slug }) => slug)])).toEqual([["To merge", ["a"]], ["Merged", ["b"]]]);
    expect(model.counts.merged).toBe(1);
  });

  const build = (items: Partial<ItemFact>[], more: Partial<RunFacts> = {}, run: { args?: { target_branch?: string }; waiting?: { why: string; items: { slug: string; since: string; for: string | undefined }[] }[] } = {}) => {
    const all = items.map((one) => ({ state: "queued", backends: [], round: 1, since: "2026-12-28T00:00:00Z", attempt: 1, speeds: [], needs: {}, ...one }) as ItemFact);
    const facts = { ...noFacts(), items: Object.fromEntries(all.map((one) => [one.slug, one])), ...more };
    return buildSpurModel({ status: "running", phases: [], agents: [], facts, saved: { provider: "codex", sessionId: "s", cwd: "/w", args: run.args }, pace: { waiting: run.waiting ?? [] } });
  };

  it("shows what an agent decides about, and asks the reader nothing", () => {
    const items = [
      { slug: "a", state: "handed_over" as const, note: "gates weakened" },
      { slug: "b", state: "parked" as const, asks: true, note: "TF32 or FP64" },
      { slug: "c", state: "writing" as const, asks: false, decision: "FP64" },
    ];
    const model = build(items);
    expect(model.items.map(({ slug, tone, decision }) => [slug, tone, decision])).toEqual([["a", "blocked", undefined], ["b", "deciding", undefined], ["c", "working", "FP64"]]);
    expect(model.latest?.said).not.toMatch(/you/i);
    expect(badgeOf({ status: "running" }, model, false).text).toBe("Running");
  });

  it("shows what is on its way into the target branch as Merging, and what is done with it there", () => {
    const model = build([
      { slug: "a", state: "green" },
      { slug: "b", state: "green", merge: "conflict", note: "an agent settles the conflict in list" },
      { slug: "c", state: "green", merge: "ready", note: "combined with 2 others: next into dev" },
      { slug: "d", state: "green", merge: "checking", note: "the check runs, then into dev" },
    ]);
    expect(model.items.map(({ slug, stage, tone, hint }) => [slug, stage, tone, hint])).toEqual([
      ["a", "To merge", "waiting", ""],
      ["b", "To merge", "working", "an agent settles the conflict in list"],
      ["c", "To merge", "waiting", "combined with 2 others: next into dev"],
      ["d", "To merge", "working", "the check runs, then into dev"],
    ]);
  });

  it("leaves an item at the step it stopped at, whether that is being decided, it broke or was canceled", () => {
    const call = (item: string, phase: string, outcome: string) => ({ seq: 1, item, phase, outcome, label: phase, startedAt: "2026-12-28T01:00:00Z" }) as never;
    const facts = { ...noFacts(), items: Object.fromEntries((["parked", "blocked", "writing", "green", "again"] as const).map((state) => [state, { slug: state, state, backends: [], round: 1, since: "2026-12-28T00:00:00Z", attempt: 1, speeds: [], needs: {} } as ItemFact])) };
    const agents = [call("parked", "Implement", "completed"), call("parked", "Review", "completed"), call("parked", "Lead", "running"), call("blocked", "Implement", "completed"), call("blocked", "Review", "completed"), call("writing", "Implement", "cancelled"), call("green", "Review", "completed")];
    const model = buildSpurModel({ status: "cancelled", agents, facts, phases: [], pace: { waiting: [] } });
    expect(Object.fromEntries(model.items.map(({ slug, stage }) => [slug, stage]))).toEqual({ parked: "Review", blocked: "Review", writing: "Implement", green: "To merge", again: "Queue" });
    const trail = (slug: string) => model.items.find((item) => item.slug === slug)?.trail.map(({ status }) => status);
    expect(trail("parked")).toEqual(["done", "pending"]);
    expect(trail("blocked")?.at(-1)).toBe("failed");
    // Set aside before its first step.
    expect(trail("again")).toEqual(["pending", "pending"]);
  });

  it("counts the speed gates that are met among those measured, a speed without a target aside", () => {
    const speeds = [{ backend: "cpu", ratio: 1.4, than: "oracle" as const }, { backend: "cuda", ratio: 1.7, than: "oracle" as const }, { backend: "cuda", ratio: 1.1, than: "cpu" as const }];
    expect(build([{ slug: "a", needs: { cpu: 1.2, cuda: 2 }, speeds }, { slug: "b", needs: { cpu: 1 } }]).gates).toEqual({ met: 1, measured: 2 });
  });

  it("says in a few words why an item is where it is", () => {
    const { items } = build(
      [
        { slug: "a", state: "merged", speeds: [{ backend: "cpu", ratio: 2.4, than: "oracle" }] },
        { slug: "b", state: "queued", after: ["a", "c"] },
        { slug: "c", state: "queued" },
        { slug: "d", state: "queued" },
      ],
      {},
      { waiting: [{ why: "A free agent", items: [{ slug: "b", since: "", for: undefined }, { slug: "c", since: "", for: undefined }] }, { why: "A file another item is changing", items: [{ slug: "d", since: "", for: "src/a.cpp" }] }] },
    );
    expect(items.map(({ hint }) => hint)).toEqual(["2.40×", "after c", "A free agent", "src/a.cpp is being changed"]);
    expect(items.map(({ wait }) => wait?.why)).toEqual([undefined, "c", "A free agent", "A file another item is changing"]);
  });

  it("ends with what happened last", () => {
    const { latest } = build([
      { slug: "a", state: "green", since: "2026-12-28T01:00:00Z" },
      { slug: "b", state: "merged", since: "2026-12-28T02:00:00Z", speeds: [{ backend: "cpu", ratio: 2.4, than: "oracle" }] },
    ]);
    expect(latest).toMatchObject({ slug: "b", said: "To merge → Merged", value: "2.40×" });
    expect(build([]).latest).toBeUndefined();
  });

  it("names the target branch when the run was given one", () => {
    expect(build([], {}, { args: { target_branch: "dev" } }).trunk.name).toBe("dev");
    expect(build([]).trunk).toEqual({ name: "trunk", suite: undefined });
  });

  it("shows on the run what somebody has to know first", () => {
    const calm = build([]);
    const red = build([], { suite: { commit: "c4e109b0a1", at: "", ok: false } });
    const text = (status: RunView["status"], model: typeof calm, ending = false, interrupted = false) => badgeOf({ status, ...(interrupted && { interrupted }) }, model, ending).text;
    expect([text("running", calm), text("running", red), text("running", red, true)]).toEqual(["Running", "Trunk Red", "Ending"]);
    expect([text("cancelled", red, true), text("completed", calm), text("error", calm), text("error", calm, false, true)]).toEqual(["Canceled", "Completed", "Failed", "Interrupted"]);
  });
});
