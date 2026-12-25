/**
 * Where a run's time went, to see what keeps it from going faster: how many
 * agents worked at once, what each step costs and how often it fails, and
 * how long items waited for a file another item was changing, for the merge
 * queue, and for a build slot. Read from the run's events; nothing is stored.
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

export interface RunStats {
  hours: number;
  agents: { started: number; failed: number; average: number; peak: number; now: number };
  items: { merged: number; mergedPerHour: number; retries: number };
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

export function runStats(run: RunView, slots: readonly SlotUse[] = [], now: number = Date.now()): RunStats {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt === undefined ? now : Date.parse(run.endedAt);
  const hours = Math.max(end - start, 1) / (60 * MIN);

  const spans = run.agents.map((agent) => ({
    step: agent.label.split("-")[0]!,
    from: Date.parse(agent.startedAt),
    to: agent.endedAt === undefined ? end : Date.parse(agent.endedAt),
    outcome: agent.outcome,
  }));
  let live = 0;
  let peak = 0;
  for (const [, change] of spans.flatMap((s) => [[s.from, 1] as const, [s.to, -1] as const]).sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    live += change;
    peak = Math.max(peak, live);
  }
  const steps = [...Map.groupBy(spans, (s) => s.step)].map(([step, calls]): StepStats => {
    const { medianMin, p90Min } = spread(calls.filter((c) => c.outcome !== "running").map((c) => (c.to - c.from) / MIN));
    return { step, calls: calls.length, running: calls.filter((c) => c.outcome === "running").length, failed: calls.filter((c) => c.outcome === "failed").length, medianMin, p90Min, totalMin: round(calls.reduce((sum, c) => sum + c.to - c.from, 0) / MIN) };
  });

  const fileWaits: number[] = [];
  const hot = new Map<string, number>();
  const blockedSince = new Map<string, number>();
  const mergeWaits: number[] = [];
  const greenSince = new Map<string, number>();
  let retries = 0;
  let merged = 0;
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
      if (writing[2] !== undefined) retries += 1;
      const since = blockedSince.get(writing[1]!);
      if (since !== undefined) fileWaits.push((at - since) / MIN);
      blockedSince.delete(writing[1]!);
    } else if (green) greenSince.set(green[1]!, at);
    else if (landed) {
      merged += 1;
      const since = greenSince.get(landed[1]!);
      if (since !== undefined) mergeWaits.push((at - since) / MIN);
    }
  }
  const still = [...blockedSince.values()].map((since) => (end - since) / MIN);

  // The slot log is the host's: other runs of the same time share it, and compete for the same slots.
  const uses = slots.filter((use) => Date.parse(use.at) >= start && Date.parse(use.at) <= end);
  const ranS = uses.reduce((sum, use) => sum + use.ranS, 0);

  return {
    hours: round(hours),
    agents: { started: run.agents.length, failed: spans.filter((s) => s.outcome === "failed").length, average: round(spans.reduce((sum, s) => sum + s.to - s.from, 0) / Math.max(end - start, 1)), peak, now: spans.filter((s) => s.outcome === "running").length },
    items: { merged, mergedPerHour: round(merged / hours), retries },
    steps: steps.sort((a, b) => b.totalMin - a.totalMin),
    files: { ...spread([...fileWaits, ...still]), still: still.length, hot: [...hot].map(([path, items]) => ({ path, items })).sort((a, b) => b.items - a.items).slice(0, 8) },
    merge: spread(mergeWaits),
    builds: { ...spread(uses.map((use) => use.waitedS / 60)), ranMin: round(ranS / 60), averageAtOnce: round((ranS * 1000) / Math.max(end - start, 1)), failed: uses.filter((use) => use.exit !== 0).length },
  };
}

export function renderStats(s: RunStats): string {
  const wait = (w: WaitStats) => `${w.count} waits, median ${w.medianMin} min, p90 ${w.p90Min} min, ${w.totalMin} min in all`;
  return [
    `${s.hours} h; agents ${s.agents.now} now, ${s.agents.average} on average, ${s.agents.peak} at peak, ${s.agents.started} started, ${s.agents.failed} died`,
    `items merged ${s.items.merged} (${s.items.mergedPerHour}/h), ${s.items.retries} further attempts`,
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
