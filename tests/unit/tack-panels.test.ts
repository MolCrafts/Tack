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

it("registers the Research panel without a job event", () => {
  const { slots } = panel("research-jobs");
  expect(slots.has("Research")).toBe(true);
  expect(slots.has("main")).toBe(true);
  expect(slots.has("sidebar.right.pane.tab")).toBe(true);
});

it("registers both the main slot and the session tab for every plugin", () => {
  for (const name of ["autodev", "research-jobs", "compute", "superagent", "taskforge"]) {
    const { slots } = panel(name);
    expect(slots.has("main")).toBe(true);
    expect(slots.has("sidebar.right.pane.tab")).toBe(true);
    expect(slots.has(name === "research-jobs" ? "Research" : name[0]!.toUpperCase() + name.slice(1))).toBe(true);
  }
});

it("joins agent calls to explicit phases only and computes group status from those calls", () => {
  const source = readFileSync(join(import.meta.dirname, "../../packages/autodev/client/client.js"), "utf8");
  const groups = runInNewContext(source.slice(source.indexOf("function callGroups"), source.indexOf("function AutodevPanel")) + "\ncallGroups(run)", {
    run: {
      phase: "Census", status: "running", phases: [{ title: "Census" }, { title: "Verify" }],
      agents: [{ seq: 7, phase: "Census", outcome: "running" }, { seq: 2, phase: "Census", outcome: "completed" }, { seq: 3, outcome: "completed" }],
      journal: { task_configs: [
        { task_type: "phase", task_id: "Census", status: "running" },
        { task_type: "phase", task_id: "Verify", status: "pending" },
        { task_type: "agent", task_id: "agent-2", config: {}, status: "completed" },
        { task_type: "agent", task_id: "agent-7", config: { phase: "Verify" }, status: "running" },
      ] },
    },
  });
  expect(groups).toMatchObject([
    { label: "Census", status: "completed", calls: [{ seq: 2 }] },
    { label: "Verify", status: "running", calls: [{ seq: 7 }] },
    { label: "Unassigned", status: "completed", calls: [{ seq: 3 }] },
  ]);
});

it("omits cycle and cross links from the default trunk and never connects unrelated tasks", () => {
  const source = readFileSync(join(import.meta.dirname, "../../scripts/plugin-viewers/workbench.js"), "utf8");
  const edges = [{ from: "a", to: "b" }, { from: "a", to: "c" }, { from: "c", to: "b" }, { from: "b", to: "a" }];
  expect(runInNewContext(source+"\nbackbone(nodes,edges)", { nodes: ["a", "b", "c", "d"].map((id) => ({ id })), edges })).toEqual(edges.slice(0,2));
});
