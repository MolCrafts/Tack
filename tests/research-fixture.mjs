// Populate the Molab fake for tests/research-browser.mjs.
export function seedDocuments(fake) {
  const path = (name) => "knowledges/" + name + ".md";
  const docs = [
    ["Goal", "goal", "Predict polymer transport from segment trajectories."],
    ["Roadmap", "roadmap", "Plan the study in six milestones."],
    ["Plan", "segment-kmc-plan", "Segment-evolution trajectory extension for PEO–LiTFSI."],
    ...["env-dependence", "locality", "markov-tau", "size-transfer"].map((name) => [
      "Hypothesis",
      "h-" + name,
      "Ion transport over 100 ps–10 ns is set by the first shell and the two nearest PEO segments. Longer-range coupling enters through the segment rates.",
    ]),
    ["Todo", "todo", "Collect the benchmark results."],
    ...["benchmark", "scales", "go-nogo", "md-compat", "transport", "speedup"].map((name, i) => [
      "Milestone",
      `m-p${i + 1}-${name}`,
      "Measure transport with error estimates.",
    ]),
    ...["dataset-scope", "fine-resolution-md", "transport-conventions", "compute-target", "analysis-in-molrs"].map(
      (name) => ["Decision", "d-" + name, "Open: frame and charges for transport."],
    ),
    ["Finding", "md-datasets-inventory", "Three 400 ns NPT sets at 430 K."],
    ["Note", "research-spec", "Record model choices."],
  ];
  for (const [cls, name, title] of docs) {
    const targets =
      name === "d-transport-conventions"
        ? [
            ["segment-kmc-plan", "derived_from"],
            ["m-p5-transport", "references"],
            ["m-p1-benchmark", "references"],
          ]
        : cls === "Goal"
          ? []
          : [
              [
                cls === "Roadmap"
                  ? "goal"
                  : cls === "Plan"
                    ? "roadmap"
                    : name === "research-spec"
                      ? "d-transport-conventions"
                      : "segment-kmc-plan",
                "derived_from",
              ],
            ];
    const body =
      name === "d-transport-conventions"
        ? "Report transport in one convention so the [KMC model](segment-kmc-plan.md), Atomiverse and the 400 ns references agree.\n\n**Options**\n\n- A — barycentric frame, formal charges. Matches the NPT results.\n- B — PEO frame, formal charges. What the segment model predicts.\n- C — both, with the full Onsager matrix in each frame."
        : "# **" + title + "**\n\nRead the [study](goal.md) and `results`. ";
    fake.docs.set(path(name), {
      name,
      cls,
      body,
      hostPath: "",
      createdBy: "research",
      sources: [],
      fields: {
        title,
        ...{
          Decision: { status: name === "d-analysis-in-molrs" ? "made" : "open" },
          Milestone: { status: name.startsWith("m-p1") ? "met" : name.startsWith("m-p6") ? "missed" : "open" },
          Hypothesis: {
            verdict:
              { "h-env-dependence": "refuted", "h-locality": "supported", "h-markov-tau": "unsettled" }[name] ?? "open",
          },
          Todo: { items: { open: 5, done: 4, blocked: 0 } },
          Note: { status: "active" },
        }[cls],
        updatedAt: new Date().toISOString(),
      },
      edges: targets.map(([to, role]) => ({ target: path(to), role })),
    });
  }
}

export function seedRun(fake) {
  const { experiment, run } = fake.seedRun({ transport: "onsager" });
  const time = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
  const task_configs = ["unwrap_trajectories", "com_positions", "msd_li_tfsi", "onsager_matrix", "transport_report"].map(
    (label, i) => ({
      label,
      status: i < 3 ? "completed" : i === 3 ? "running" : "pending",
      started_at: i < 4 ? time(840 - i * 140) : undefined,
      finished_at: i < 3 ? time(710 - i * 140) : undefined,
    }),
  );
  fake.executions.set(
    run,
    ["failed", "running"].map((status, i) => ({
      id: "e0" + (i + 1),
      runId: run,
      mode: "initial",
      status,
      createdAt: time(i ? 840 : 1800),
      executor: { backend: "molq" },
      environment: {},
      workflow: { task_configs, loops: [], parallels: [] },
      log: "14:21:07  onsager_matrix   80000 frames loaded\n14:22:31    Li++   0.61 ± 0.08\n14:24:55    Li--   0.88 ± 0.11\n14:27:40    block 6 of 10\n",
    })),
  );
  for (const [key, doc] of fake.docs) {
    const role = { "m-p1-benchmark": "references", "h-locality": "references", "md-datasets-inventory": "derived_from" }[
      doc.name
    ];
    if (!role) fake.docs.delete(key);
    else doc.edges = [{ target: `molab:experiment/${experiment}/run/${run}`, role }];
  }
  const finding = "knowledges/md-datasets-inventory.md";
  fake.docs.get(finding).body = "## Local structure predicts ion motion\n\nAcross three 400 ns trajectories at 430 K, the nearest two polymer segments explained most of the variation in lithium displacement.\n\nThe association persisted when each trajectory was held out in turn.";
  fake.link(finding, "knowledges/h-locality.md", "supports");
}
