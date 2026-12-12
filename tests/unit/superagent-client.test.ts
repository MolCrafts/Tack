/**
 * The Superagent browser panel (packages/superagent/client/client.js), loaded
 * the way DSH loads it (window.__ModuleLoader__) over a minimal React stand-in:
 * function components are called once, hooks return their initial state.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "@rstest/core";

type Props = Record<string, unknown> & { children?: unknown[] };
interface El {
  type: unknown;
  props: Props;
}
type Host = { tag: string; props: Props; children: (Host | string)[] };

const Fragment = Symbol("Fragment");
const React = {
  Fragment,
  createElement: (type: unknown, props: Props | null, ...children: unknown[]): El => ({ type, props: { ...(props ?? {}), children } }),
  useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
  useEffect: () => {},
  useMemo: (fn: () => unknown) => fn(),
};

function resolve(node: unknown): (Host | string)[] {
  if (node === null || node === undefined || node === false || node === true) return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(resolve);
  const el = node as El;
  if (el.type === Fragment) return resolve(el.props.children);
  if (typeof el.type === "function") return resolve((el.type as (p: Props) => unknown)(el.props));
  return [{ tag: String(el.type), props: el.props, children: resolve(el.props.children) }];
}
const text = (nodes: (Host | string)[]): string => nodes.map((n) => (typeof n === "string" ? n : n.tag === "style" ? "" : text(n.children))).join("");
function findAll(nodes: (Host | string)[], pred: (h: Host) => boolean): Host[] {
  return nodes.flatMap((n) => (typeof n === "string" ? [] : [...(pred(n) ? [n] : []), ...findAll(n.children, pred)]));
}
const button = (nodes: (Host | string)[], label: string): Host => {
  const found = findAll(nodes, (h) => h.tag === "button" && text(h.children) === label);
  expect(found).toHaveLength(1);
  return found[0]!;
};

function load() {
  let mod: { id: string; factory: (require: (name: string) => unknown) => Record<string, unknown> } | undefined;
  const source = readFileSync(join(import.meta.dirname, "..", "..", "packages", "superagent", "client", "client.js"), "utf8");
  runInNewContext(source, { window: { __ModuleLoader__: { load: (m: typeof mod) => (mod = m) } }, URL, Date, Number, String, Math, Object, Array, JSON });
  expect(mod?.id).toBe("@tack/superagent");
  return mod!.factory((name) => {
    expect(name).toBe("react");
    return React;
  }) as { inject: string[]; apply(ctx: unknown): void; views: Record<string, (...args: never[]) => unknown> };
}

const NOW = Date.parse("2026-12-10T12:00:00Z");
const config = { repos: ["MolCrafts/Atomiverse"], trigger: "@tack", label: "tack", botLogin: "tack[bot]", defaultDriver: "codex", maxAttempts: 3, pollIntervalMs: 15_000, webhook: false };
const base = { repo: "MolCrafts/Atomiverse", isPr: false, driver: "codex", pending: [], notes: [], attempts: 0, failures: 0, history: [], createdAt: NOW - 3_600_000, updatedAt: NOW - 60_000 };
const ESC = String.fromCharCode(27);

const tasks = [
  {
    ...base,
    key: "MolCrafts/Atomiverse#26",
    number: 26,
    title: "Add a smoke-test note",
    url: "https://github.com/MolCrafts/Atomiverse/issues/26",
    stage: "running",
    branch: "tack/26-add-a-smoke-test-note",
    base: "master",
    prNumber: 27,
    pushedSha: "59a0cd9f53777e8b16cd87c376acfb30ddaaeb97",
    session: { driver: "codex", ref: "thread-0123456789abcdef" },
    attempts: 5,
    transientFailures: 1,
    notes: [
      { triggerId: "comment:1", kind: "mention", actor: "Roy-Kid", body: "@tack please do this", at: NOW - 3_000_000 },
      { triggerId: "checks:27:abc:failure", kind: "checks_failed", actor: "", at: NOW - 600_000 },
    ],
    history: [
      { n: 1, driver: "codex", startedAt: NOW - 3_000_000, endedAt: NOW - 2_900_000, turns: 1, outcome: "ready", summary: "Added the note." },
      { n: 2, driver: "codex", startedAt: NOW - 1_000_000, endedAt: NOW - 990_000, turns: 0, outcome: "failed", error: "GitHub GET …: 503" },
      { n: 3, driver: "codex", startedAt: NOW - 120_000, turns: 1 },
    ],
    summary: "Fixed thread limits in discovered CTest tests.",
    live: { attempt: 3, driver: "codex", startedAt: NOW - 120_000, lastEventAt: NOW - 5_000, events: [
      { at: NOW - 60_000, type: "command", text: "ctest -R Virial" },
      { at: NOW - 5_000, type: "message", text: `${ESC}[31mI'll inspect the macOS log${ESC}[0m` },
    ] },
  },
  { ...base, key: "MolCrafts/Atomiverse#30", number: 30, title: "Retrying one", stage: "queued", nextRunAt: NOW + 90_000, failures: 1, lastError: "worker crashed" },
  { ...base, key: "MolCrafts/Atomiverse#31", number: 31, title: "CI one", stage: "waiting", waitingOn: "ci", prNumber: 40 },
  { ...base, key: "MolCrafts/Atomiverse#32", number: 32, title: "Review one", stage: "waiting", waitingOn: "review", prNumber: 41 },
  { ...base, key: "MolCrafts/Atomiverse#33", number: 33, title: "Question", stage: "waiting", waitingOn: "human" },
  { ...base, key: "MolCrafts/Atomiverse#34", number: 34, title: "Merged", stage: "done", prNumber: 42 },
  { ...base, key: "MolCrafts/Atomiverse#35", number: 35, title: "Stuck", stage: "blocked", failures: 3, lastError: "could not build" },
];
const snapshot = { paused: false, running: 1, maxWorkers: 2, config, health: { pollFailures: 0, lastPollAt: NOW - 4_000 }, tasks, effects: { pending: 0, failed: [] } };

describe("Superagent panel", () => {
  it("registers a sidebar entry, a main panel and the session tab", () => {
    const plugin = load();
    expect(plugin.inject).toEqual(["slots", "layout", "sidebarRightTabs"]);
    const registered: { name: string; id?: string; label?: string; key?: string }[] = [];
    const tabs: { id: string; kind: string }[] = [];
    plugin.apply({
      effect: (fn: () => unknown) => void fn(),
      sidebarRightTabs: { register: (definition: { id: string; kind: string }) => void tabs.push(definition) },
      slots: { inject: (_name: string, fn: () => void) => fn(), register: (spec: { name: string }) => registered.push(spec) },
      layout: { selectPanel: () => {} },
    });
    expect(tabs).toMatchObject([{ id: "@tack/superagent", kind: "superagent" }]);
    expect(registered.map((r) => r.name)).toEqual(["sidebar.right.pane.tab", "main", "tack.superagent.panel", "sidebar.panellist"]);
    expect(registered[3]).toMatchObject({ id: "tack-superagent", label: "Superagent" });
  });

  it("shows how to switch the Superagent on when its API is not mounted", () => {
    const { views } = load();
    const out = text(resolve(React.createElement(views.SuperagentView, { data: null, error: Object.assign(new Error("no route"), { status: 404 }), now: NOW, adding: false, setAdding: () => {} } as never)));
    expect(out).toContain("switched off in this Tack");
    expect(out).toContain("tack web --patch enable.yml");
  });

  it("lists active tasks with their stage and shows the selected one in full", () => {
    const { views } = load();
    const calls: unknown[] = [];
    const tree = resolve(React.createElement(views.SuperagentView, { data: snapshot, error: null, now: NOW, selected: null, onSelect: () => {}, act: async (b: unknown) => calls.push(b), showConversation: () => {}, adding: false, setAdding: () => {} } as never));
    const out = text(tree);
    expect(out).toContain("1/2 working · polled 4s ago");
    expect(out).toContain("Active · 5");
    expect(out).toContain("Finished · 2");
    for (const label of ["Working · codex · attempt 3", "Retrying in 1m 30s", "Waiting for CI", "Ready for review", "Waiting for a person"]) expect(out).toContain(label);
    // Detail of the first active task.
    expect(out).toContain("MolCrafts/Atomiverse#26");
    expect(out).toContain("#27");
    expect(out).toContain("59a0cd9f53");
    expect(out).toContain("1 GitHub/network retries");
    expect(out).toContain("I'll inspect the macOS log");
    expect(out).not.toContain(ESC);
    expect(out).toContain("CI failed");
    expect(out).toContain("pushed");
    expect(out).toContain("Fixed thread limits");
    const links = findAll(tree, (h) => h.tag === "a").map((a) => a.props.href);
    expect(links).toContain("https://github.com/MolCrafts/Atomiverse/pull/27");
    expect(links).toContain("https://github.com/MolCrafts/Atomiverse/commit/59a0cd9f53777e8b16cd87c376acfb30ddaaeb97");

    (button(tree, "Pause").props.onClick as () => void)();
    expect(calls).toEqual([{ action: "pause" }]);
  });

  it("shows finished and blocked tasks, poll trouble and failed GitHub writes", () => {
    const { views } = load();
    const data = { ...snapshot, paused: true, health: { pollFailures: 2, pollError: "MolCrafts/Atomiverse: fetch failed", lastPollAt: NOW - 40_000 }, tasks: tasks.filter((t) => t.stage === "blocked" || t.stage === "done"), effects: { pending: 1, failed: [{ id: "e1", taskKey: "MolCrafts/Atomiverse#35", kind: "comment", error: "403 forbidden" }] } };
    const calls: unknown[] = [];
    const tree = resolve(React.createElement(views.SuperagentView, { data, error: null, now: NOW, selected: "MolCrafts/Atomiverse#35", onSelect: () => {}, act: async (b: unknown) => calls.push(b), showConversation: () => {}, adding: false, setAdding: () => {} } as never));
    const out = text(tree);
    expect(out).toContain("Paused");
    expect(out).toContain("GitHub polling failed 2× in a row");
    expect(out).toContain("1 GitHub write gave up: comment on MolCrafts/Atomiverse#35 (403 forbidden)");
    expect(out).toContain("Nothing in progress.");
    expect(out).toContain("Blocked");
    expect(out).toContain("could not build");
    expect(findAll(tree, (h) => h.tag === "button" && text(h.children) === "Cancel")).toHaveLength(0);
    (button(tree, "Run again").props.onClick as () => void)();
    (button(tree, "Resume").props.onClick as () => void)();
    expect(calls).toEqual([{ action: "retry", task: "MolCrafts/Atomiverse#35" }, { action: "resume" }]);
  });

  it("offers a new-task form over the configured repositories", () => {
    const { views } = load();
    const tree = resolve(React.createElement(views.SuperagentView, { data: { ...snapshot, tasks: [] }, error: null, now: NOW, selected: null, onSelect: () => {}, act: async () => {}, showConversation: () => {}, adding: true, setAdding: () => {} } as never));
    const form = findAll(tree, (h) => h.tag === "form");
    expect(form).toHaveLength(1);
    expect(findAll(form, (h) => h.tag === "option").map((o) => o.props.value)).toEqual(["MolCrafts/Atomiverse", "codex", "claude"]);
    expect(text(form)).toContain("Same as commenting @tack on the issue.");
  });
});
