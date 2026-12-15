import { expect, it, rs } from "@rstest/core";
import { citations, workflowGraph } from "../../scripts/plugin-viewers/graph.ts";
import {
  autodevState,
  documentState,
  parallelState,
  runState,
  superagentState,
  taskState,
} from "../../scripts/plugin-viewers/state.ts";
import { workflowFixture } from "../workflow-fixture.ts";
import { layered } from "../../scripts/plugin-viewers/layout.ts";

it("maps document fields only on the declaring class", () => {
  for (const cls of ["Observation", "Finding", "Literature", "Note", "Report", "Manuscript", "Goal", "Roadmap", "Plan"])
    expect(documentState({ cls, status: "open" }).tone).toBeNull();
  for (const [cls, status, tone] of [
    ["Milestone", "open", null],
    ["Milestone", "met", "done"],
    ["Milestone", "missed", "failed"],
    ["Decision", "open", "you"],
    ["Decision", "made", "done"],
    ["Hypothesis", "open", null],
    ["Hypothesis", "supported", "done"],
    ["Hypothesis", "refuted", "failed"],
    ["Hypothesis", "unsettled", "you"],
  ] as const) {
    expect(documentState({ cls, status, verdict: status })).toMatchObject({
      tone,
      label: tone ? status : "",
      fraction: tone ? 1 : null,
    });
  }
  for (const [open, done, blocked, tone, label] of [
    [5, 4, 0, "partial", "4/9"],
    [0, 9, 0, "done", "9/9"],
    [3, 4, 2, "you", "4/9 · 2 blocked"],
  ] as const)
    expect(documentState({ cls: "Todo", items: { open, done, blocked } })).toMatchObject({
      tone,
      label,
      fraction: done / 9,
    });
});
it("counts each milestone once across all paths and ranks sources first", () => {
  const nodes = ["Goal", "Roadmap", "Plan", "Milestone", "Milestone"].map((cls, i) => ({
    cls,
    id: String(i),
    status: i === 3 ? "met" : "open",
  }));
  const edges = [
    [1, 0],
    [2, 1],
    [3, 2],
    [4, 2],
    [3, 0],
  ].map(([from, to]) => ({ from: String(from), to: String(to) }));
  const graph = citations(nodes, edges);
  expect(graph.nodes.map((n) => n.rank)).toEqual([0, 1, 2, 3, 3]);
  for (const n of graph.nodes.slice(0, 3))
    expect(n.progress).toMatchObject({ fraction: 0.5, label: "1/2", tone: "partial" });
  nodes[4]!.status = "met";
  expect(citations(nodes, edges).nodes[0]?.progress.label).toBe("all met");
  const warn = rs.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const cyclic = [...edges, { from: "0", to: "2" }];
    expect(citations(nodes, cyclic).links).toEqual(citations(nodes.toReversed(), cyclic.toReversed()).links.reverse());
    expect(warn).toHaveBeenCalledWith("Dropped cyclic citation", "1", "0", undefined);
  } finally {
    warn.mockRestore();
  }
});
it("renders task, run and lane progress from the source counts", () => {
  const tasks = [
    { title: "Build", status: "completed" },
    { title: "Check", status: "running" },
  ];
  expect(runState("running", tasks)).toMatchObject({ tone: "partial", fraction: 0.5, label: "1/2" });
  expect(runState("failed", tasks).label).toBe("failed 1/2");
  expect(runState("succeeded", tasks).tone).toBe("done");
  expect(runState("cancelled", tasks)).toMatchObject({ tone: null, label: "cancelled" });
  expect(taskState("running").fraction).toBeNull();
  expect(taskState("failed").tone).toBe("failed");
  const steps = Array.from({ length: 6 }, (_, i) => ({
    title: "Step " + i,
    status: i === 0 ? "done" : i === 1 ? "running" : "pending",
  }));
  expect(autodevState("running", steps)).toMatchObject({ fraction: 1 / 6, label: "Step 1 1/6", repeats: 0 });
  expect(autodevState("blocked", steps).label).toBe("blocked at Step 1");
  expect(autodevState("landed", steps, 2).label).toBe("landed 2.00×");
  expect(autodevState("needs-user", steps).tone).toBe("you");
  for (const [stage, waitingOn, tone, label] of [
    ["waiting", "human", "you", "waiting for you 1/2"],
    ["waiting", "ci", "partial", "waiting for CI 1/2"],
    ["done", "", "done", "done"],
    ["failed", "", "failed", "blocked at Check"],
    ["blocked", "", "failed", "blocked at Check"],
  ] as const)
    expect(superagentState({ origin: "ci", stage, waitingOn, attempts: 3 }, tasks)).toMatchObject({
      tone,
      label,
      repeats: 3,
    });
});
it("ranks the workflow once per task, excluding the repeat and retaining parallel outcomes", () => {
  const { loops, links, task_configs, parallels } = workflowFixture();
  const graph = workflowGraph(
    task_configs.map((t) => ({ id: t.task_id })),
    links,
    loops,
    parallels,
  );
  expect(graph.nodes.map((n) => n.rank)).toEqual([0, 1, 2, 3, 4, 5]);
  expect(graph.links.length).toBe(5);
  expect(graph.nodes[1]?.parallel).toBe(parallels[0]);
  expect(parallelState(parallels[0]!).label).toBe("×4 · 4/4");
  expect(parallelState({ width: 4, elements: { completed: 3, failed: 1 } }).tone).toBe("failed");
  const scene = layered(
    graph.nodes.map((n, i) => [{ ...n, rank: i, kind: "Task", chipWidth: 100 }]),
    0.5,
    900,
    new Map(),
    [...loops, { body: ["equilibrate", "sample", "converged", "analyse"], until: "analyse", on_exit: "report" }],
    true,
  );
  const [outer, inner] = scene.frames;
  expect(inner!.y).toBeGreaterThan(outer!.y);
  expect(inner!.y + inner!.h).toBeLessThan(outer!.y + outer!.h);
});

it("reads recorded loop iterations and fan-out from the Molab workflow endpoint", async () => {
  const { startFakeMolab } = await import("../fake-molab.ts");
  const { Journal } = await import("../../packages/research/src/molab/schemas.ts");
  const fake = await startFakeMolab();
  try {
    const { run, experiment } = fake.seedRun({ temperature: 300 });
    const workflow = workflowFixture("forced");
    fake.executions.set(run, [
      {
        id: "e01",
        runId: run,
        mode: "initial",
        status: "completed",
        createdAt: new Date().toISOString(),
        executor: { backend: "local" },
        environment: {},
        workflow,
      },
    ]);
    const response = await fetch(
      fake.url + "/api/projects/P1/experiments/" + experiment + "/runs/" + run + "/executions/e01/workflow",
    );
    expect(Journal.parse(await response.json()).workflow).toEqual(workflow);
    expect(Journal.parse({ status: "running", workflow: { task_configs: [] } }).workflow).toEqual({ task_configs: [] });
  } finally {
    await fake.close();
  }
});
