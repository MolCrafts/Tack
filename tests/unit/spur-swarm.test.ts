// Where the marks of the Spur panel's swarm stand, and its dependency graph.
import { describe, expect, it } from "@rstest/core";
import { clustersOf, dependencyGraph, layFrame, leastHeight, markSize, moved, type Mark } from "../../packages/spur/client/layout.ts";
import { buildSpurModel, rulingName } from "../../packages/spur/client/model.ts";
import { spurBoard } from "../spur-board.ts";

const mark = (slug: string, tone: Mark["tone"] = "working", more: Partial<Mark> = {}): Mark => ({ slug, tone, stage: "Queue", after: [], movedAt: "", ...more });
const stagesOf = (counts: number[]) => counts.map((count, i) => ({ name: `s${i}`, items: Array.from({ length: count }, (_, k) => mark(`${i}-${k}`)) }));
const TEN = [27, 12, 24, 14, 10, 8, 15, 12, 9, 108];

describe("the swarm", () => {
  it.each([
    [TEN, 960],
    [TEN, 1240],
    [[2, 0, 0, 0, 0, 1, 2, 0, 0, 3], 2000],
    [[40, 60, 60, 60, 60, 60, 60, 60, 40, 2000], 820],
  ])("keeps the circles apart and inside, for %j at %i px", (counts, width) => {
    const stages = stagesOf(counts);
    const clusters = clustersOf(stages, layFrame(counts, width, 400, 16));
    expect(clusters[0]!.x - clusters[0]!.r).toBeGreaterThanOrEqual(0);
    expect(clusters.at(-1)!.x + clusters.at(-1)!.r).toBeLessThanOrEqual(width);
    for (const [i, next] of clusters.slice(1).entries()) expect(next.x - next.r).toBeGreaterThan(clusters[i]!.x + clusters[i]!.r);
    for (const { x, y, r, dots } of clusters) for (const dot of dots) expect(Math.hypot(dot.x - x, dot.y - y)).toBeLessThanOrEqual(r);
  });

  it.each([
    [TEN, 590],
    [TEN, 300],
    [TEN, 240],
    [[2, 0, 0, 0, 0, 1, 2, 0, 0, 900], 300],
  ])("runs down a pane too narrow for the names, with room for them beside the circles, for %j at %i px", (counts, width) => {
    const least = leastHeight(counts, width, 16);
    for (const height of [least, 700, 900]) {
      const frame = layFrame(counts, width, height, 16);
      const clusters = clustersOf(stagesOf(counts), frame);
      expect(frame.length).toBe(Math.max(least, height));
      expect(markSize(frame.unit)).toBeGreaterThan(1);
      expect(new Set(clusters.map(({ x }) => x))).toEqual(new Set([width / 2]));
      expect(clusters[0]!.y - clusters[0]!.r).toBeGreaterThanOrEqual(0);
      expect(clusters.at(-1)!.y + clusters.at(-1)!.r).toBeLessThanOrEqual(frame.length);
      for (const [i, next] of clusters.slice(1).entries()) expect(next.y - next.r).toBeGreaterThan(clusters[i]!.y + clusters[i]!.r);
      for (const { x, y, r, dots } of clusters) {
        expect(x - r).toBeGreaterThanOrEqual(4 * 16);
        for (const dot of dots) expect(Math.hypot(dot.x - x, dot.y - y)).toBeLessThanOrEqual(r);
      }
    }
  });

  it("fits a narrow pane of one screen, larger where there is more room, and leaves two lines of text beside every circle", () => {
    expect(leastHeight(TEN, 280, 16)).toBeLessThan(500);
    expect(layFrame(TEN, 280, 700, 16).unit).toBeGreaterThan(layFrame(TEN, 280, 500, 16).unit);
    for (const rem of [16, 32]) {
      const { along } = layFrame(Array(10).fill(0), 280, 0, rem);
      for (const [i, y] of along.slice(1).entries()) expect(y - along[i]!).toBeGreaterThanOrEqual(1.875 * rem);
    }
  });

  it("stands still while items move on, and is laid out again when they no longer fit or the pane changes", () => {
    const frame = layFrame(TEN, 1240, 500, 16);
    expect(layFrame([26, 13, ...TEN.slice(2)], 1240, 500, 16, frame)).toBe(frame);
    // A stage that is drawn as a ring grows slowly with its count.
    expect(layFrame([26, 13, ...TEN.slice(2, -1), 2000], 1240, 500, 16, frame)).not.toBe(frame);
    expect(layFrame(TEN, 1000, 500, 16, frame)).not.toBe(frame);
  });

  it("puts at the rim what does not get on, then what came last", () => {
    const items = [mark("asks", "deciding", { movedAt: "1" }), mark("new", "working", { movedAt: "3" }), mark("old", "working", { movedAt: "2" }), mark("waits", "waiting", { movedAt: "9" })];
    const [cluster] = clustersOf([{ name: "Queue", items }], layFrame([4], 900, 400, 16));
    expect(cluster!.dots.map(({ item }) => item.slug)).toEqual(["waits", "old", "new", "asks"]);
  });

  it("names the items that went to another stage, and none that is new", () => {
    const at = (slug: string, stage: string, x: number) => ({ item: mark(slug, "working", { stage }), x, y: 0 });
    const flights = moved([at("a", "Queue", 1), at("b", "Queue", 2)], [at("a", "Implement", 5), at("b", "Queue", 3), at("c", "Queue", 4)]);
    expect(flights.map(({ slug, from, to }) => [slug, from.x, to.x])).toEqual([["a", 1, 5]]);
  });
});

describe("areas, their leads and the reports", () => {
  const run = spurBoard().runs[0]!;
  const model = (facts: Partial<typeof run.facts>) => buildSpurModel({ ...run, pace: { waiting: [] }, facts: { ...run.facts, ...facts } });
  const ruling = (slug: string, area: string, more = {}) => ({ at: "2026-12-30T08:00:00Z", area, slug, kind: "merge" as const, decision: "accept", text: "good", ...more });

  it("are not shown for a run that has none", () => {
    expect(model({})).toMatchObject({ areas: [], reports: [] });
  });

  it("puts every item in one area, with what was merged and what its lead ruled", () => {
    const items = Object.fromEntries(Object.entries(run.facts.items).map(([slug, item]) => [slug, { ...item, ...(slug === "casscf" && { area: "B" }) }]));
    const { areas, items: all } = model({ items, areas: [{ id: "A", name: "First" }, { id: "B", name: "Second" }], rulings: [ruling("rhf", "A"), ruling("casscf", "B", { kind: "question", decision: "go_on", asked: "which grid?" })] });
    expect(areas.map(({ name, items, merged, rulings }) => [name, items.length, merged, rulings.length])).toEqual([["First", all.length - 1, 3, 1], ["Second", 1, 0, 1]]);
    expect(all.find(({ slug }) => slug === "casscf")!.rulings.map(rulingName)).toEqual(["Question answered"]);
  });

  it("makes one area of a run without any, once its lead has ruled", () => {
    expect(model({ rulings: [ruling("rhf", "engine")] }).areas).toMatchObject([{ id: "engine", name: "All items", merged: 3 }]);
  });

  it("shows the newest report first", () => {
    expect(model({ reports: [{ at: "1", text: "old" }, { at: "2", text: "new" }] }).reports.map(({ text }) => text)).toEqual(["new", "old"]);
  });
});

describe("the dependency graph", () => {
  it("has a column a step and keeps a chain on its row", () => {
    const graph = dependencyGraph([
      mark("a-core", "merged"),
      mark("a-grad", "working", { after: ["a-core"] }),
      mark("a-hess", "waiting", { after: ["a-grad"] }),
      mark("b-core"),
      mark("b-grad", "waiting", { after: ["b-core"] }),
      mark("alone", "waiting"),
    ]);
    expect(Object.fromEntries(graph.nodes.map(({ item, column, row }) => [item.slug, [column, row]]))).toEqual({ "a-core": [0, 0], "a-grad": [1, 0], "a-hess": [2, 0], "b-core": [0, 1], "b-grad": [1, 1] });
    expect(graph.edges).toHaveLength(3);
    expect(graph.left).toBe(0);
  });

  it("gives two items after the same one a row each", () => {
    const { nodes } = dependencyGraph([mark("core"), mark("x", "waiting", { after: ["core"] }), mark("y", "waiting", { after: ["core"] })]);
    expect(new Set(nodes.map(({ column, row }) => `${column} ${row}`)).size).toBe(3);
  });

  it("leaves out what is merged with all it needed, and an item the run does not know", () => {
    expect(dependencyGraph([mark("a", "merged"), mark("b", "merged", { after: ["a"] })]).nodes).toEqual([]);
    expect(dependencyGraph([mark("b", "waiting", { after: ["gone"] })]).nodes).toEqual([]);
  });

  it("says how many items did not fit", () => {
    const many = Array.from({ length: 40 }, (_, i) => [mark(`p${i}`), mark(`c${i}`, "waiting", { after: [`p${i}`] })]).flat();
    const graph = dependencyGraph(many);
    expect(graph.nodes.length).toBeLessThanOrEqual(24);
    expect(graph.left).toBe(40 - graph.nodes.length / 2);
  });
});
