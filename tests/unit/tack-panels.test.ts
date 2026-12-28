/** Load the published client slot registrations against a minimal DSH and React stand-in. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "@rstest/core";

import { autodevBoard } from "../autodev-board.ts";
import { pace } from "../../packages/autodev/src/pace.ts";
import { board, buildAutodevModel, grouped, speeds } from "../../packages/autodev/client/model.ts";
import { buildSuperagentModel } from "../../packages/superagent/client/model.ts";
import { isAutodevHandoff, matchSuperagentTask } from "../../scripts/plugin-viewers/superagent-task.ts";
import { buildResearchModel, splitLineage } from "../../packages/research/client/model.ts";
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
  expect(grouped(items).map((group) => [group.label, group.items.length])).toEqual([["At work", 2], ["Blocked", 1], ["Landed", 3]]);
  const row = items.find((r) => r.item.continued)!;
  expect(row.trail.map((t) => t.status)).toEqual(["done", "done", "done", "skipped", "done", "running", "pending"]);
  expect(speeds(row.item).map((s) => s.met)).toEqual([true, false, undefined]);
  expect(
    items
      .at(-1)
      ?.trail.slice(5)
      .map((s) => s.status),
  ).toEqual(["failed", "pending"]);
});

it("builds high-density Flow, Matrix, and Bottleneck Valves models including queued items and 500+ agent scale", () => {
  const run = autodevBoard().runs[0]!;
  const runWithPace = { ...run, pace: pace([run as never]) };
  const { items: rows } = board(runWithPace.progress, runWithPace.agents);
  const model = buildAutodevModel(runWithPace, rows);
  // Includes both the 6 progress items AND the 2 queued facts items (ri-mp2, casscf)
  expect(model.counts.all).toBe(8);
  expect(model.counts.landed).toBe(3);
  expect(model.counts.working).toBe(2);
  expect(model.counts.waiting).toBe(2);
  expect(model.counts.blocked).toBe(1);
  const fileValve = model.valves.find((v) => v.id === "valve:file");
  expect(fileValve?.subtitle).toContain("src/scf/rhf.cpp");
  expect([...(fileValve?.slugs ?? [])]).toEqual(["ri-mp2"]);

  // Scale smoke test: 640 items across 6 areas
  const bigFacts = {
    ...runWithPace.facts,
    areas: [
      { id: "H", name: "Molecular DFT" },
      { id: "G", name: "Grid Integrals" },
      { id: "I", name: "ERI Kernels" },
      { id: "S", name: "SCF & DIIS" },
      { id: "P", name: "Post-HF" },
      { id: "T", name: "Tooling" },
    ],
    items: Object.fromEntries(
      Array.from({ length: 640 }, (_, i) => {
        const slug = `kernel-${String(i).padStart(4, "0")}`;
        const area = ["H", "G", "I", "S", "P", "T"][i % 6]!;
        const state = i < 225 ? "merged" : i < 244 ? "green" : i < 310 ? "queued" : i < 321 ? "blocked" : "writing";
        return [
          slug,
          {
            slug,
            area,
            backends: ["cpu", "cuda"],
            round: 2,
            state: state as "merged" | "green" | "queued" | "blocked" | "writing",
            since: runWithPace.startedAt,
            attempt: i % 17 === 0 ? 2 : 1,
            speeds: state === "merged" ? [{ backend: "cuda", ratio: 2.5, than: "oracle" as const }] : [],
            needs: { cuda: 2 },
            ...(i === 300 ? { asks: true, note: "Choose Lebedev-590 or Treutler grid?" } : {}),
          },
        ];
      }),
    ),
  };
  const bigModel = buildAutodevModel({ ...runWithPace, facts: bigFacts, progress: { ...runWithPace.progress, items: [] } }, []);
  expect(bigModel.counts.all).toBe(640);
  expect(bigModel.areas).toHaveLength(6);
  expect(bigModel.needsYou).toHaveLength(1);
  expect(bigModel.needsYou[0]?.slug).toBe("kernel-0300");
});

it("builds Superagent Daemon Monitor model and matches Autodev PR handoffs", () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  const snapshot = {
    paused: false,
    config: {
      repos: ["molcrafts/tack", "molcrafts/pyscf-gpu"],
      trigger: "@tack-bot",
      botLogin: "tack-bot[bot]",
      defaultDriver: "codex" as const,
      reviewLabel: "tack",
    },
    watch: {
      "molcrafts/tack": { issues: { labels: ["tack"] }, prs: { onOpen: true, ci: true }, branches: ["dev"] },
      "molcrafts/pyscf-gpu": { issues: { labels: ["tack"] }, prs: { onOpen: true, ci: true }, branches: ["main"] },
    },
    health: { lastPollAt: now - 15_000, pollFailures: 0 },
    effects: { failed: [] },
    tasks: [
      {
        key: "molcrafts/pyscf-gpu#419",
        repo: "molcrafts/pyscf-gpu",
        number: 419,
        isPr: true,
        title: "Implement eri_j_matrix CUDA kernel",
        url: "https://github.com/molcrafts/pyscf-gpu/pull/419",
        branch: "autodev/eri_j_matrix",
        pushedSha: "a1b2c3d4e5f60000",
        stage: "waiting" as const,
        waitingOn: "ci" as const,
        driver: "codex" as const,
        attempts: 1,
        failures: 0,
        transientFailures: 0,
        updatedAt: now - 60_000,
        createdAt: now - 300_000,
        summary: "Awaiting CUDA regression suite on PR #419.",
        ci: { sha: "a1b2c3d4e5f60000", state: "running" as const },
        notes: [{ triggerId: "t1", kind: "labeled" as const, actor: "autodev", at: now - 300_000, body: "tack label" }],
        pending: [],
        history: [{ n: 1, startedAt: now - 240_000, endedAt: now - 90_000, outcome: "ready" as const }],
      },
      {
        key: "molcrafts/tack#312",
        repo: "molcrafts/tack",
        number: 312,
        isPr: false,
        title: "Add Apple HIG liquid glass toolbar",
        url: "https://github.com/molcrafts/tack/issues/312",
        stage: "waiting" as const,
        waitingOn: "human" as const,
        driver: "claude" as const,
        attempts: 1,
        failures: 0,
        transientFailures: 0,
        updatedAt: now - 120_000,
        createdAt: now - 600_000,
        summary: "Should dark mode use pure black or #1c1c1e elevated surfaces?",
        notes: [{ triggerId: "t2", kind: "mention" as const, actor: "roykid", at: now - 600_000, body: "@tack-bot check" }],
        pending: [],
        history: [{ n: 1, startedAt: now - 540_000, endedAt: now - 120_000, outcome: "waiting" as const }],
      },
      {
        key: "molcrafts/tack#310",
        repo: "molcrafts/tack",
        number: 310,
        isPr: true,
        title: "Fix SSE reconnect backoff",
        url: "https://github.com/molcrafts/tack/pull/310",
        stage: "done" as const,
        driver: "codex" as const,
        attempts: 1,
        failures: 0,
        transientFailures: 0,
        updatedAt: now - 900_000,
        createdAt: now - 1_800_000,
        notes: [{ triggerId: "t3", kind: "review" as const, actor: "roykid", at: now - 1_800_000, body: "review" }],
        pending: [],
        history: [{ n: 1, startedAt: now - 1_700_000, endedAt: now - 900_000, outcome: "ready" as const }],
      },
    ],
  };

  const model = buildSuperagentModel(snapshot as never, "", now);
  expect(model.repoRows).toHaveLength(2);
  expect(model.counts.all).toBe(3);
  expect(model.counts.waitingCi).toBe(1);
  expect(model.counts.needsUser).toBe(1);
  expect(model.counts.doneToday).toBe(1);
  expect(model.needsYou.map((i) => i.id)).toEqual(["molcrafts/tack#312"]);
  expect(model.valves.some((v) => v.id === "valve:ci")).toBe(true);
  expect(model.valves.some((v) => v.id === "valve:handoffs")).toBe(true);
  expect(model.metrics.find((m) => m.key === "handoffs")?.value).toBe("1 active PR");

  // Composable Autodev <-> Superagent matching helpers
  expect(isAutodevHandoff(snapshot.tasks[0] as never)).toBe(true);
  expect(isAutodevHandoff(snapshot.tasks[1] as never)).toBe(false);
  expect(matchSuperagentTask(snapshot.tasks as never, "eri_j_matrix")?.key).toBe("molcrafts/pyscf-gpu#419");
  expect(matchSuperagentTask(snapshot.tasks as never, "nonexistent")).toBeNull();
});

it("builds Research Graph, Index metrics, Triage, and upstream/downstream lineage split", () => {
  const now = Date.UTC(2026, 11, 28, 14, 0, 0);
  const notes = [
    { relPath: "knowledges/goal.md", name: "goal", cls: "Goal", title: "Predict transport", updatedAt: new Date(now - 60_000).toISOString() },
    { relPath: "knowledges/h-locality.md", name: "h-locality", cls: "Hypothesis", verdict: "supported", title: "Local shell", updatedAt: new Date(now - 60_000).toISOString() },
    { relPath: "knowledges/d-frame.md", name: "d-frame", cls: "Decision", status: "open", title: "Choose frame", updatedAt: new Date(now - 60_000).toISOString() },
    { relPath: "knowledges/m-1.md", name: "m-1", cls: "Milestone", status: "met", title: "Benchmark", updatedAt: new Date(now - 60_000).toISOString() },
  ];
  const edges = [
    { source: "knowledges/h-locality.md", target: "knowledges/goal.md", kind: "document" as const, role: "derived_from" },
    { source: "knowledges/d-frame.md", target: "knowledges/h-locality.md", kind: "document" as const, role: "derived_from" },
    { source: "knowledges/h-locality.md", target: "molab:experiment/E1/run/R1", kind: "ref" as const, role: "derived_from" },
  ];
  const executions = [
    { id: "e02", run: "R1", runName: "transport=onsager", experiment: "E1", experimentName: "Screen 1", status: "running", startedAt: new Date(now - 600_000).toISOString() },
  ];
  const model = buildResearchModel(notes, edges, executions, new Set(["R1"]), false, now);
  expect(model.counts.docs).toBe(4);
  expect(model.counts.runs).toBe(1);
  expect(model.counts.openDecisions).toBe(1);
  expect(model.counts.metMilestones).toBe(1);
  expect(model.needsYou.map((n) => n.name)).toEqual(["d-frame"]);
  expect(model.activeRuns[0]?.citedBy).toEqual(["h-locality"]);
  expect(model.metrics).toHaveLength(4);
  const split = splitLineage("knowledges/h-locality.md", [
    { node: { id: "knowledges/goal.md" }, role: "Derived from", link: { from: "knowledges/h-locality.md", to: "knowledges/goal.md" } },
    { node: { id: "knowledges/d-frame.md" }, role: "Derived from", link: { from: "knowledges/d-frame.md", to: "knowledges/h-locality.md" } },
  ]);
  expect(split.upstream.map((u) => u.node.id)).toEqual(["knowledges/goal.md"]);
  expect(split.downstream.map((d) => d.node.id)).toEqual(["knowledges/d-frame.md"]);
});
