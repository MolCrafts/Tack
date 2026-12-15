/** Load the published client slot registrations against a minimal DSH and React stand-in. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "@rstest/core";

import { autodevBoard } from "../autodev-board.ts";
import { board, speeds } from "../../packages/autodev/client/model.ts";
import { backbone } from "../../scripts/plugin-viewers/graph.ts";
import { query } from "../../scripts/plugin-viewers/format.ts";
function panel(pkg: string) {
  const slots = new Set<string>();
  const source = readFileSync(join(import.meta.dirname, "../../packages", pkg, "lib/client.js"), "utf8");
  type Module = { factory(load: () => unknown): { apply(ctx: unknown): void } };
  function load(mod: Module) {
    mod
      .factory(() => ({}))
      .apply({
        effect() {},
        slots: {
          inject: (_name: string, fn: () => void) => fn(),
          register: (slot: { name: string; label?: string }) => slots.add(slot.label ?? slot.name),
        },
      });
  }

  runInNewContext(source, { window: { __ModuleLoader__: { load } }, location: { hash: "" } });
  return { slots };
}
it("encodes session and run identifiers independently", () => {
  const endpoint = "api/tack/autodev";
  const urls = [query(endpoint, { session: "x&y" }), query(endpoint, { run: "a/b" })];
  expect(urls).toEqual(["api/tack/autodev?session=x%26y", "api/tack/autodev?run=a%2Fb"]);
});

it("keeps Research and its embedded chat in the same session tab across fullscreen changes", () => {
  const { slots } = panel("research");
  expect([...slots.keys()].sort()).toEqual(["sidebar.right.pane.tab", "sidebar.right.pane.tab.title", "tack.research.chat"]);
});

it("registers both the main slot and the session tab for every plugin", () => {
  for (const name of ["autodev", "compute", "superagent", "taskforge"]) {
    const { slots } = panel(name);
    expect(slots.has("main")).toBe(true);
    expect(slots.has("sidebar.right.pane.tab")).toBe(true);
    expect(slots.has("sidebar.right.pane.tab.title")).toBe(true);
    expect(slots.has("sidebar.panellist")).toBe(false);
  }
});

it("tallies each item once at its latest wave, marks met and missed speeds, and places items on their steps", () => {
  const run = autodevBoard().runs[0]!;
  const { items, tallies } = board(run.progress, run.agents);
  expect(tallies.map((t) => t.count)).toEqual([3, 2, 1]);
  const row = items.find((r) => r.item.continued)!;
  expect(row.trail.map((t) => t.status)).toEqual(["done", "done", "done", "done", "running", "pending"]);
  expect(speeds(row.item).map((s) => s.met)).toEqual([true, false, undefined]);
  expect(
    items
      .at(-1)
      ?.trail.slice(4)
      .map((s) => s.status),
  ).toEqual(["failed", "pending"]);
});
it("omits cycle and cross links from the default trunk and never connects unrelated tasks", () => {
  const edges = [
    { from: "a", to: "b" },
    { from: "a", to: "c" },
    { from: "c", to: "b" },
    { from: "b", to: "a" },
  ];
  expect(
    backbone(
      ["a", "b", "c", "d"].map((id) => ({ id })),
      edges,
    ),
  ).toEqual(edges.slice(0, 2));
});
