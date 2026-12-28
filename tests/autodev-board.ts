import type { ItemProgress, RunProgress } from "../packages/autodev/src/progress.ts";
import type { RunFacts } from "../packages/autodev/src/facts.ts";
import type { RunAgent } from "../packages/autodev/src/runs.ts";

export function autodevBoard(now = Date.now()) {
  const phases = [
    "Bootstrap",
    "Census",
    "Research",
    "Implement",
    "Port",
    "Simplify",
    "Optimize",
    "Verify",
    "Deliver",
    "Ledger",
  ];
  const progress: RunProgress = {
    wave: 2,
    maxWaves: 3,
    backends: [{ name: "cpu", where: "local" }],
    items: [],
    phases: phases.map((phase, i) => ({
      phase,
      wave: i ? 2 : 0,
      status: i < 6 ? "completed" : i === 6 ? "running" : "pending",
      unit: "items",
      current: i < 6 ? 3 : 0,
      total: 3,
    })),
  };
  const agents: RunAgent[] = [];
  const time = (i: number) => new Date(now - 3600000 + i * 60000).toISOString();
  function item(slug: string, round: number, count: number, extra: Partial<ItemProgress> = {}) {
    const row: ItemProgress = {
      slug,
      round,
      backends: ["cpu"],
      state: "writing",
      since: time(0),
      attempt: 1,
      needs: {},
      speeds: [],
      through: phases.slice(2, extra.state ? 8 : 2 + count),
      ...extra,
    };
    progress.items.push(row);
    const active = row.state === "writing";
    for (const phase of phases.slice(2, 2 + count + Number(active))) {
      const seq = agents.length + 1;
      const running = active && phase === phases[2 + count];
      agents.push({
        seq,
        phase,
        item: slug,
        label: phase.toLowerCase() + "-" + slug,
        childId: String(seq),
        startedAt: time(seq),
        endedAt: running ? undefined : time(seq + 1),
        outcome: running ? "running" : "completed",
      });
    }
  }
  for (const [slug, ratio] of [
    ["rhf", 2.4],
    ["eri-transform", 1.82],
    ["core-hamiltonian", 3.1],
  ] as const)
    item(slug, 1, 6, { state: "merged", speeds: [{ backend: "cpu", ratio, than: "oracle" }], needs: { cpu: 1.2 } });
  item("mp2-df", 2, 4, {
    continued: true,
    attempt: 2,
    note: "Reduce the CUDA transfer time before landing.",
    needs: { cpu: 1.2, cuda: 3 },
    speeds: [
      { backend: "cpu", ratio: 1.4, than: "oracle" },
      { backend: "cuda", ratio: 2.5, than: "oracle" },
      { backend: "cuda", ratio: 1.1, than: "cpu" },
    ],
  });
  item("ccsd", 2, 3);
  item("grid-integrals", 2, 5, {
    state: "blocked",
    attempt: 2,
    needs: { cpu: 1.2, cuda: 2 },
    speeds: [
      { backend: "cpu", ratio: 1.48, than: "oracle" },
      { backend: "cuda", ratio: 1.6, than: "oracle" },
    ],
    note: "Reduce the CUDA transfer time or revise the target before retrying.",
  });
  const run = {
    id: "wave/engine-042",
    name: "Autodev",
    status: "running",
    phase: "Optimize",
    startedAt: time(0),
    saved: { provider: "codex", args: { agents: 8 } },
    description: "Port the integral kernels.",
    lines: [{ text: "census w2: two more" }],
    phases: phases.map((title) => ({ title, detail: "Inspect the " + title + " calls." })),
    cancellable: true,
    agents,
    progress,
    facts: {} as RunFacts,
  };
  // The same items as the loop reports them: three merged, two that wait.
  const waiting = { state: "queued" as const, backends: ["cpu"], round: 2, attempt: 1, speeds: [], needs: {}, since: time(20) };
  run.facts = {
    backends: [],
    areas: [],
    round: 2,
    retries: [],
    items: {
      ...Object.fromEntries(progress.items.map((one, i) => [one.slug, { ...one, state: one.state === "unfinished" ? "writing" : one.state, ...(one.state === "merged" && { mergedAt: time(15 + 12 * i) }) }])),
      "ri-mp2": { ...waiting, slug: "ri-mp2" },
      casscf: { ...waiting, slug: "casscf" },
    },
    waits: [{ kind: "file", slug: "ri-mp2", path: "src/scf/rhf.cpp", from: time(20) }],
  };
  return {
    runs: [run],
    autodev: { name: run.name, description: run.description, phases },
    provider: "codex",
    providers: ["codex", "claude-code"],
  };
}
