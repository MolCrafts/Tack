/** Load the published client slot registrations against a minimal DSH and React stand-in. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "@rstest/core";

type Component = (props: Record<string, unknown>) => unknown;
function panel(pkg: string) {
  const urls: string[] = [];
  const slots = new Map<string, Component>();
  const react = {
    createElement(type: unknown, props: Record<string, unknown>) {
      if (typeof type === "function" && type.name === "RunDetail") return type(props);
      return null;
    },
    useState: (initial: unknown) => [initial === null ? null : typeof initial === "object" ? { value: { runs: [{ id: "a/b", status: "running" }], lines: [], agents: [] } } : initial, () => {}],
    useEffect: (fn: () => unknown) => fn(),
  };
  const source = readFileSync(join(import.meta.dirname, "../../packages", pkg, "client/client.js"), "utf8");
  type Module = { factory(load: () => unknown): { apply(ctx: unknown): void } };
  function load(mod: Module) {
    mod.factory(() => react).apply({
      effect() {},
      slots: {
        inject: (_name: string, fn: () => void) => fn(),
        register: (slot: { name: string; label?: string }, component: Component) => slots.set(slot.label ?? slot.name, component),
      },
    });
  }
  runInNewContext(source, {
    window: { __ModuleLoader__: { load } }, location: { hash: "" }, URLSearchParams, AbortController,
    setInterval: () => 1, fetch: async (url: string) => { urls.push(url); return Response.json({ run: {} }); },
  });
  return { slots, urls };
}

it("keeps the session and run query parameters when polling with an abort signal", () => {
  const { slots, urls } = panel("autodev");
  slots.get("sidebar.right.pane.tab")!({ sessionId: "x&y" });
  expect(urls).toEqual(["api/tack/autodev?session=x%26y", "api/tack/autodev?run=a%2Fb"]);
});

it("puts Research beside the chat, and full screen as a main panel that carries the chat, never a nav page", () => {
  const { slots } = panel("research");
  expect([...slots.keys()].sort()).toEqual(["main", "sidebar.right.pane.tab", "tack.research.chat", "tack.research.panel", "tack.research.panel.chat"]);
});

it("registers both the main slot and the session tab for every plugin", () => {
  for (const name of ["autodev", "compute", "superagent", "taskforge"]) {
    const { slots } = panel(name);
    expect(slots.has("main")).toBe(true);
    expect(slots.has("sidebar.right.pane.tab")).toBe(true);
    expect(slots.has(name[0]!.toUpperCase() + name.slice(1))).toBe(true);
  }
});

it("tallies each item once at its latest wave, marks met and missed speeds, and places items on their steps", () => {
  const source = readFileSync(join(import.meta.dirname, "../../packages/autodev/client/client.js"), "utf8");
  const helpers = source.slice(source.indexOf("// ---- What the pane shows"), source.indexOf("// ---- The pane ----"));
  const item = (slug: string, wave: number, extra: Record<string, unknown> = {}) => ({ slug, wave, continued: false, speeds: [], needs: {}, through: [], calls: [], ...extra });
  const progress = {
    wave: 2, maxWaves: 3,
    phases: [{ phase: "Census", wave: 2, status: "completed" }, { phase: "Implement", wave: 2, status: "running" }, { phase: "Verify", wave: 2, status: "pending" }, { phase: "Ledger", wave: 2, status: "pending" }],
    items: [
      item("mp2-df", 1, { verdict: "continuing" }), item("rhf", 1, { verdict: "green" }), item("eri", 1, { verdict: "blocked" }),
      item("mp2-df", 2, { continued: true, through: ["Research", "Implement"] }), item("ccsd", 2),
    ],
    calls: [{ seq: 22, phase: "Research", wave: 2, item: "ccsd" }, { seq: 9, phase: "Port", wave: 1, item: "ccsd" }],
  };
  const agents = [{ seq: 22, outcome: "running" }, { seq: 9, outcome: "running" }];
  const result = runInNewContext(`${helpers}\n({ tally: tally(progress), meter: waveMeter(progress), trail: trailOf(progress.items[4], progress, agents), through: trailOf(progress.items[3], progress, agents),
    speeds: speedChips({ speeds: [{ backend: "cpu", ratio: 1.4, than: "oracle" }, { backend: "cuda", ratio: 2.5, than: "oracle" }, { backend: "cuda", ratio: 1.1, than: "cpu" }], needs: { cpu: 1.2, cuda: 3 } }) })`,
    { progress, agents, duration: () => "" });
  expect(result.tally).toEqual({ landed: 1, progress: 2, blocked: 1 });
  expect(result.meter).toEqual([1, 0.25, 0]);
  expect(result.trail).toEqual(["run", "wait", "wait", "wait", "wait", "wait"]);
  expect(result.through).toEqual(["done", "done", "wait", "wait", "wait", "wait"]);
  expect(result.speeds.map((c: { ok: boolean | null }) => c.ok)).toEqual([true, false, null]);
});

it("omits cycle and cross links from the default trunk and never connects unrelated tasks", () => {
  const source = readFileSync(join(import.meta.dirname, "../../scripts/plugin-viewers/workbench.js"), "utf8");
  const edges = [{ from: "a", to: "b" }, { from: "a", to: "c" }, { from: "c", to: "b" }, { from: "b", to: "a" }];
  expect(runInNewContext(source+"\nbackbone(nodes,edges)", { nodes: ["a", "b", "c", "d"].map((id) => ({ id })), edges })).toEqual(edges.slice(0,2));
});
