import { expect, it } from "@rstest/core";
import { lineage } from "../../scripts/plugin-viewers/graph.ts";
import { layered, lanes, pitch, ranks } from "../../scripts/plugin-viewers/layout.ts";

const items = Array.from({ length: 17 }, (_, i) => ({
  id: String(i),
  rank: 0,
  order: i < 9 ? 0 : 1,
  kind: "doc",
  cls: i < 9 ? "Plan" : "Decision",
  chipWidth: 105,
}));

it("keeps the screen grid legible throughout the camera range", () => {
  expect(pitch(1)).toBe(20);
  for (const k of [0.1, 0.25, 0.59, 0.6, 1, 1.4, 2, 3]) {
    expect(pitch(k)).toBeGreaterThanOrEqual(12);
    expect(pitch(k)).toBeLessThanOrEqual(40);
  }
});

it("wraps wide ranks by class and keeps geometry stable on refresh", () => {
  const plan = ranks(items, 640, 810);
  expect(plan.rows.length).toBeGreaterThan(1);
  expect(plan.rows.flat().map((n) => n.order)).toEqual(items.map((n) => n.order));
  expect(ranks(items.toReversed(), 640, 810)).toEqual(plan);
  for (const [k, width] of [
    [0.59, 105],
    [0.6, 216],
    [1.4, 216],
    [1.41, 320],
  ] as const) {
    const { nodes } = layered(plan.rows, k, 640);
    expect(nodes).toHaveLength(17);
    for (const [i, a] of nodes.entries()) {
      expect(a.w).toBe(width);
      for (const b of nodes.slice(i + 1)) {
        expect(b.y >= a.y + a.h || b.x >= a.x + a.w).toBe(true);
      }
    }
  }
});

it("places every lane below its header at both row densities", () => {
  const groups = [
    { label: "First", items: items.slice(0, 8) },
    { label: "Second", items: items.slice(8) },
  ];
  for (const k of [0.5, 1, 2]) {
    const scene = lanes(groups, k, 640);
    expect(scene.nodes[8]!.y).toBeGreaterThan(scene.labels[1]!.y);
    expect(scene.labels[1]!.y).toBeGreaterThan(scene.nodes[7]!.y + scene.nodes[7]!.h);
    expect(scene.nodes[0]!.h).toBe(k < 0.6 ? 40 : 64);
  }
});

it("lights the whole chain above and below a node, not its siblings", () => {
  // goal <- plan <- h1 <- m1 <- d1, and plan <- h2 (a sibling branch of h1)
  const links = [
    { from: "plan", to: "goal" },
    { from: "h1", to: "plan" },
    { from: "h2", to: "plan" },
    { from: "m1", to: "h1" },
    { from: "d1", to: "m1" },
  ];
  const line = lineage(links, "h1");
  expect([...line.nodes].sort()).toEqual(["d1", "goal", "h1", "m1", "plan"]);
  expect(line.edges.has(links[2]!)).toBe(false);
  expect(line.edges.size).toBe(4);
});

it("centres every overview line on the widest one", () => {
  const rows = [items.slice(0, 9), items.slice(9)];
  const scene = layered(rows, 0.5, 900);
  const lines = Map.groupBy(scene.nodes, (n) => n.y);
  const middles = [...lines.values()].map((line) => (line[0]!.x + line.at(-1)!.x + line.at(-1)!.w) / 2);
  for (const m of middles) expect(Math.abs(m - middles[0]!)).toBeLessThan(0.5);
});
