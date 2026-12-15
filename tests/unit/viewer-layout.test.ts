import { expect, it } from "@rstest/core";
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
