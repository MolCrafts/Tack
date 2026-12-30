// Where the marks of the Spur panel's swarm stand, and its dependency graph.
import { describe, expect, it } from "@rstest/core";
import { clustersOf, dependencyGraph, layFrame, moved, type Mark } from "../../packages/spur/client/layout.ts";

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
    const frame = layFrame(counts, width, 400, 16);
    const clusters = clustersOf(stagesOf(counts), frame);
    expect(new Set(clusters.map(({ x }) => x))).toEqual(new Set([width / 2]));
    expect(clusters[0]!.y - clusters[0]!.r).toBeGreaterThanOrEqual(0);
    expect(clusters.at(-1)!.y + clusters.at(-1)!.r).toBeLessThanOrEqual(frame.length);
    for (const [i, next] of clusters.slice(1).entries()) expect(next.y - next.r).toBeGreaterThan(clusters[i]!.y + clusters[i]!.r);
    for (const { x, y, r, dots } of clusters) {
      expect(x - r).toBeGreaterThanOrEqual(4 * 16);
      for (const dot of dots) expect(Math.hypot(dot.x - x, dot.y - y)).toBeLessThanOrEqual(r);
    }
  });

  it("does not move when only the height of a narrow pane changes", () => {
    const frame = layFrame(TEN, 300, 400, 16);
    expect(layFrame(TEN, 300, 900, 16, frame)).toBe(frame);
    expect(layFrame([26, 13, ...TEN.slice(2)], 300, 900, 16, frame)).toBe(frame);
  });

  it("stands still while items move on, and is laid out again when they no longer fit or the pane changes", () => {
    const frame = layFrame(TEN, 1240, 500, 16);
    expect(layFrame([26, 13, ...TEN.slice(2)], 1240, 500, 16, frame)).toBe(frame);
    expect(layFrame([26, 13, ...TEN.slice(2, -1), 400], 1240, 500, 16, frame)).not.toBe(frame);
    expect(layFrame(TEN, 1000, 500, 16, frame)).not.toBe(frame);
  });

  it("puts at the rim what needs somebody, then what came last", () => {
    const items = [mark("asks", "needs-user", { movedAt: "1" }), mark("new", "working", { movedAt: "3" }), mark("old", "working", { movedAt: "2" }), mark("waits", "waiting", { movedAt: "9" })];
    const [cluster] = clustersOf([{ name: "Queue", items }], layFrame([4], 900, 400, 16));
    expect(cluster!.dots.map(({ item }) => item.slug)).toEqual(["waits", "old", "new", "asks"]);
  });

  it("names the items that went to another stage, and none that is new", () => {
    const at = (slug: string, stage: string, x: number) => ({ item: mark(slug, "working", { stage }), x, y: 0 });
    const flights = moved([at("a", "Queue", 1), at("b", "Queue", 2)], [at("a", "Research", 5), at("b", "Queue", 3), at("c", "Queue", 4)]);
    expect(flights.map(({ slug, from, to }) => [slug, from.x, to.x])).toEqual([["a", 1, 5]]);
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
