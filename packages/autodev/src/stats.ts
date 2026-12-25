/**
 * Where a run's time went, to see what keeps it from going faster: how many
 * agents worked at once, what each step costs and how often it fails, and
 * how long items waited for a file another item was changing, for the merge
 * queue, and for a build slot. And what a feature costs: the working time of
 * all agents that worked on it, every attempt included. Read from the run's events; nothing is stored.
 */
import type { RunView } from "./runs.js";
import type { SlotUse } from "./slot.js";

export interface StepStats {
  step: string;
  calls: number;
  running: number;
  failed: number;
  medianMin: number;
  p90Min: number;
  totalMin: number;
}

export interface WaitStats {
  count: number;
  medianMin: number;
  p90Min: number;
  totalMin: number;
}

/** One delivered item: the time its agents worked, added up, and the time from its first agent to its merge. */
export interface FeatureCost {
  slug: string;
  agentMin: number;
  agents: number;
  elapsedMin: number;
}

export interface FeatureStats {
  /** Agent working time per merged item, its own agents only. */
  averageAgentMin: number;
  medianAgentMin: number;
  averageElapsedMin: number;
  averageAgents: number;
  /** All agent time of the run over its merged items: the census, the merge queue, retries and unfinished items too. */
  allInAgentMin: number;
  merged: FeatureCost[];
  /** Items an agent works on right now. */
  working: string[];
  /** Items with agent time and no merge yet. */
  unfinished: { items: number; agentMin: number };
}

export interface RunStats {
  hours: number;
  /** `average`: agents at work at the same time, over the whole run; `lastHour`: over its last hour; `callMin`: how long one agent works. */
  agents: { lastHour: number; callMin: number; started: number; failed: number; average: number; peak: number; now: number };
  items: { merged: number; mergedPerHour: number; retries: number };
  features: FeatureStats;
  steps: StepStats[];
  /** Items that had a plan but another item was changing one of their files; `still` are waiting now. */
  files: WaitStats & { still: number; hot: { path: string; items: number }[] };
  /** From an item's green verdict to the end of the merge round that took it. */
  merge: WaitStats;
  builds: WaitStats & { ranMin: number; averageAtOnce: number; failed: number };
}

const MIN = 60_000;
const round = (value: number) => Math.round(value * 10) / 10;
const pick = (sorted: readonly number[], share: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;

/** Durations in minutes. */
function spread(minutes: readonly number[]): WaitStats {
  const sorted = [...minutes].sort((a, b) => a - b);
  return { count: sorted.length, medianMin: round(pick(sorted, 0.5)), p90Min: round(pick(sorted, 0.9)), totalMin: round(sorted.reduce((sum, value) => sum + value, 0)) };
}

/** The steps whose agents work for one item; the others serve the run. */
const ITEM_CALL = /^(?:research|impl|port|verify|repair|review|optimize|revert|simplify|confirm)-(.+)$/;

/** Several runs as one, for what the machine as a whole achieves. */
export function together(runs: readonly RunView[]): RunView {
  const ended = runs.map((run) => run.endedAt);
  return {
    ...runs[0]!,
    startedAt: runs.map((run) => run.startedAt).sort()[0]!,
    endedAt: ended.includes(undefined) ? undefined : ended.sort().at(-1),
    agents: runs.flatMap((run) => run.agents),
    lines: runs.flatMap((run) => run.lines).sort((a, b) => a.at.localeCompare(b.at)),
  } as RunView;
}

function featureStats(spans: readonly { label: string; from: number; to: number; outcome: string }[], mergedAt: ReadonlyMap<string, number>, since: number): FeatureStats {
  // Every item starts with a research call or continues a branch with an impl call; the longest slug wins, so `a-b` is not taken for `a`.
  const slugs = [...new Set([...mergedAt.keys(), ...spans.flatMap((s) => /^(?:research|impl)-(.+)$/.exec(s.label)?.[1] ?? [])])].sort((a, b) => b.length - a.length);
  const byItem = Map.groupBy(spans, (s) => {
    const rest = ITEM_CALL.exec(s.label)?.[1];
    return rest === undefined ? undefined : slugs.find((slug) => rest === slug || rest.startsWith(`${slug}-`));
  });
  const minutes = (calls: readonly { from: number; to: number }[]) => calls.reduce((sum, c) => sum + c.to - c.from, 0) / MIN;
  const merged = [...mergedAt].filter(([, at]) => at >= since).map(([slug, at]): FeatureCost => {
    const calls = byItem.get(slug) ?? [];
    return { slug, agentMin: round(minutes(calls)), agents: calls.length, elapsedMin: round((at - Math.min(at, ...calls.map((c) => c.from))) / MIN) };
  });
  const open = [...byItem].filter(([slug]) => slug !== undefined && !mergedAt.has(slug));
  const mean = (values: readonly number[]) => (values.length === 0 ? 0 : round(values.reduce((sum, value) => sum + value, 0) / values.length));
  return {
    averageAgentMin: mean(merged.map((f) => f.agentMin)),
    medianAgentMin: spread(merged.map((f) => f.agentMin)).medianMin,
    averageElapsedMin: mean(merged.map((f) => f.elapsedMin)),
    averageAgents: mean(merged.map((f) => f.agents)),
    allInAgentMin: merged.length === 0 ? 0 : round(minutes(spans.map((s) => ({ from: Math.max(s.from, since), to: Math.max(s.to, since) }))) / merged.length),
    merged: merged.sort((a, b) => b.agentMin - a.agentMin),
    working: open.filter(([, calls]) => calls.some((c) => c.outcome === "running")).map(([slug]) => slug!),
    unfinished: { items: open.length, agentMin: round(open.reduce((sum, [, calls]) => sum + minutes(calls), 0)) },
  };
}

/** With `since`, what happened from then on; an item merged in that time counts with all the work it ever took. */
export function runStats(run: RunView, slots: readonly SlotUse[] = [], now: number = Date.now(), since?: number): RunStats {
  const start = Math.max(Date.parse(run.startedAt), since ?? 0);
  const end = run.endedAt === undefined ? now : Date.parse(run.endedAt);
  const hours = Math.max(end - start, 1) / (60 * MIN);

  const spans = run.agents.map((agent) => ({
    label: agent.label,
    step: agent.label.split("-")[0]!,
    from: Date.parse(agent.startedAt),
    to: agent.endedAt === undefined ? end : Date.parse(agent.endedAt),
    outcome: agent.outcome,
  }));
  const inTime = spans.filter((s) => s.to >= start);
  let live = 0;
  let peak = 0;
  for (const [, change] of inTime.flatMap((s) => [[s.from, 1] as const, [s.to, -1] as const]).sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    live += change;
    peak = Math.max(peak, live);
  }
  const steps = [...Map.groupBy(inTime, (s) => s.step)].map(([step, calls]): StepStats => {
    const { medianMin, p90Min } = spread(calls.filter((c) => c.outcome !== "running").map((c) => (c.to - c.from) / MIN));
    return { step, calls: calls.length, running: calls.filter((c) => c.outcome === "running").length, failed: calls.filter((c) => c.outcome === "failed").length, medianMin, p90Min, totalMin: round(calls.reduce((sum, c) => sum + c.to - c.from, 0) / MIN) };
  });

  const fileWaits: number[] = [];
  const hot = new Map<string, number>();
  const blockedSince = new Map<string, number>();
  const mergeWaits: number[] = [];
  const greenSince = new Map<string, number>();
  let retries = 0;
  const mergedAt = new Map<string, number>();
  for (const line of run.lines) {
    if (line.kind !== "log") continue;
    const at = Date.parse(line.at);
    const waiting = /^waiting (\S+): \S+ is changing (.+)$/.exec(line.text);
    const writing = /^writing (\S+?)( \(attempt \d+\))?: /.exec(line.text);
    const green = /^(\S+): green \(/.exec(line.text);
    const landed = /^merged (\S+) \(round \d+\)$/.exec(line.text);
    if (waiting) {
      blockedSince.set(waiting[1]!, at);
      hot.set(waiting[2]!, (hot.get(waiting[2]!) ?? 0) + 1);
    } else if (writing) {
      if (writing[2] !== undefined && at >= start) retries += 1;
      const since = blockedSince.get(writing[1]!);
      if (since !== undefined && at >= start) fileWaits.push((at - since) / MIN);
      blockedSince.delete(writing[1]!);
    } else if (green) greenSince.set(green[1]!, at);
    else if (landed) {
      mergedAt.set(landed[1]!, at);
      const since = greenSince.get(landed[1]!);
      if (since !== undefined && at >= start) mergeWaits.push((at - since) / MIN);
    }
  }
  const still = [...blockedSince.values()].map((since) => (end - since) / MIN);

  // The slot log is the host's: other runs of the same time share it, and compete for the same slots.
  const uses = slots.filter((use) => Date.parse(use.at) >= start && Date.parse(use.at) <= end);
  const ranS = uses.reduce((sum, use) => sum + use.ranS, 0);

  const merged = [...mergedAt.values()].filter((at) => at >= start).length;
  const atOnce = (from: number) => round(spans.reduce((sum, s) => sum + Math.max(0, Math.min(s.to, end) - Math.max(s.from, from)), 0) / Math.max(end - from, 1));
  const over = inTime.filter((s) => s.outcome !== "running");
  return {
    hours: round(hours),
    agents: { lastHour: atOnce(Math.max(start, end - 60 * MIN)), callMin: round(over.reduce((sum, s) => sum + s.to - s.from, 0) / MIN / Math.max(over.length, 1)), started: inTime.length, failed: inTime.filter((s) => s.outcome === "failed").length, average: atOnce(start), peak, now: spans.filter((s) => s.outcome === "running").length },
    items: { merged, mergedPerHour: round(merged / hours), retries },
    features: featureStats(spans, mergedAt, start),
    steps: steps.sort((a, b) => b.totalMin - a.totalMin),
    files: { ...spread([...fileWaits, ...still]), still: still.length, hot: [...hot].map(([path, items]) => ({ path, items })).sort((a, b) => b.items - a.items).slice(0, 8) },
    merge: spread(mergeWaits),
    builds: { ...spread(uses.map((use) => use.waitedS / 60)), ranMin: round(ranS / 60), averageAtOnce: round((ranS * 1000) / Math.max(end - start, 1)), failed: uses.filter((use) => use.exit !== 0).length },
  };
}

export function renderStats(s: RunStats): string {
  const wait = (w: WaitStats) => `${w.count} waits, median ${w.medianMin} min, p90 ${w.p90Min} min, ${w.totalMin} min in all`;
  return [
    `${s.hours} h; agents at once: ${s.agents.average} on average, ${s.agents.lastHour} in the last hour, ${s.agents.now} now, ${s.agents.peak} at peak`,
    `agent calls: ${s.agents.started} started, ${s.agents.failed} died, ${s.agents.callMin} min each on average`,
    `items merged ${s.items.merged} (${s.items.mergedPerHour}/h), ${s.items.retries} further attempts`,
    s.items.merged === 0
      ? `agent time per feature: none merged yet`
      : `agent time per feature: ${s.features.averageAgentMin} min on average (median ${s.features.medianAgentMin}), ${s.features.averageAgents} agents, ${s.features.averageElapsedMin} min from first agent to merge; ${s.features.allInAgentMin} min with everything else the run did`,
    ...s.features.merged.slice(0, 20).map((f) => `  ${String(f.agentMin).padStart(6)} min  ${String(f.agents).padStart(2)} agents  ${String(f.elapsedMin).padStart(6)} min to merge  ${f.slug}`),
    `unfinished: ${s.features.unfinished.items} items, ${s.features.unfinished.agentMin} min of agent time so far`,
    "",
    "step         calls  running  died  median   p90  total (min)",
    ...s.steps.map((t) => `${t.step.padEnd(12)} ${String(t.calls).padStart(5)} ${String(t.running).padStart(8)} ${String(t.failed).padStart(5)} ${String(t.medianMin).padStart(7)} ${String(t.p90Min).padStart(5)} ${String(t.totalMin).padStart(6)}`),
    "",
    `files another item was changing: ${wait(s.files)}; waiting now ${s.files.still}`,
    ...s.files.hot.map((h) => `  ${h.items} x ${h.path}`),
    `green to merged: ${wait(s.merge)}`,
    `build slots (this host): ${wait(s.builds)}; ran ${s.builds.ranMin} min, ${s.builds.averageAtOnce} at once, ${s.builds.failed} failed`,
    "",
  ].join("\n");
}
