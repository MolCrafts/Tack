// A recorded workflow spanning fan-out, a repeat and an exit. Used by browser and graph tests.
export function workflowFixture(mode: "running" | "finished" | "forced" = "running") {
  const ids = ["build", "equilibrate", "sample", "converged", "analyse", "report"];
  const count = mode === "forced" ? 50 : 7;
  const iterations = Array.from({ length: count }, (_, i) => {
    const live = i === count - 1 && mode === "running",
      start = Date.now() - (count - i) * 20000;
    return {
      index: i + 1,
      status: live ? ("running" as const) : ("completed" as const),
      route: live ? null : i === count - 1 ? "exit" : "continue",
      forced_exit: i === count - 1 && mode === "forced",
      started_at: new Date(start).toISOString(),
      finished_at: live ? null : new Date(start + 18000).toISOString(),
      tasks: { sample: live ? "running" : "completed", converged: live ? "pending" : "completed" },
    };
  });
  return {
    execution: "e01",
    task_configs: ids.map((task_id, i) => ({
      task_id,
      task_type: "Controller",
      executor: "local",
      resources: { cores: 4 },
      attempts: 1,
      status: i < 2 || mode !== "running" ? "completed" : i === 2 ? "running" : "pending",
    })),
    links: [
      ...ids.slice(1).map((to, i) => ({ from: ids[i]!, to, kind: i === 3 ? "exit" : "data" })),
      { from: "converged", to: "sample", kind: "continue" },
    ],
    loops: [{ until: "converged", body: ["sample", "converged"], max_iters: 50, on_exit: "analyse", iterations }],
    parallels: [
      {
        body: "equilibrate",
        map_over: "temperatures",
        join: "collect",
        max_concurrency: 4,
        width: 4,
        elements: { pending: 0, running: 0, completed: 4, failed: 0 },
      },
    ],
  };
}
