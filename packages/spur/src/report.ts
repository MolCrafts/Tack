/**
 * `tack spur report`: the few numbers a person who left the run alone wants
 * now and then, as tables: the last stretch beside the whole run, the machines,
 * and how far each area is. `stats` has the detail behind them.
 */
import { noFacts, type RunFacts } from "./facts.js";
import { type PlacesUse, placesUse, usesLine } from "./limit.js";
import { type LoadSample, machineLoad, type MachineLoad } from "./load.js";
import type { RunView } from "./runs.js";
import { runStats, type RunStats } from "./stats.js";

export interface AreaProgress {
  id: string;
  name: string;
  /** Items an agent is working on, items that wait for the next step, items merged. */
  working: number;
  waiting: number;
  merged: number;
  mergedRecently: number;
  /** Average agent time per merged item; undefined before the first. */
  agentMin?: number;
  /** Merged items per backend. */
  backends: Record<string, number>;
}

export interface RunReport {
  at: string;
  windowMin: number;
  hours: number;
  recent: RunStats;
  whole: RunStats;
  load: { recent: MachineLoad[]; whole: MachineLoad[] };
  areas: AreaProgress[];
  /** What the places did, and what limits the run; of one run only. */
  use?: { recent?: PlacesUse; whole?: PlacesUse };
  /** Commits on the target branch that the run did not make. */
  outside: NonNullable<RunFacts["outside"]>;
}

const MIN = 60_000;

export function runReport(run: RunView & { several?: true }, samples: readonly LoadSample[], windowMin: number, now: number = Date.now()): RunReport {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt === undefined ? now : Date.parse(run.endedAt);
  const from = Math.max(start, end - windowMin * MIN);
  const whole = runStats(run, now);
  const recent = runStats(run, now, from);

  const { areas: named, items, outside = [] } = run.facts ?? noFacts();
  const done = new Map(whole.features.merged.map((f) => [f.slug, f]));
  const lately = new Set(recent.features.merged.map((f) => f.slug));
  const busy = new Set(whole.features.working);
  const areas = named.map(({ id, name }): AreaProgress => {
    const own = Object.values(items).filter((item) => item.area === id);
    const merged = own.filter((item) => item.state === "merged");
    const costs = merged.flatMap(({ slug }) => done.get(slug)?.agentMin ?? []);
    const backends: Record<string, number> = {};
    for (const item of merged) for (const backend of item.backends) backends[backend] = (backends[backend] ?? 0) + 1;
    return {
      id,
      name,
      working: own.filter(({ slug }) => busy.has(slug)).length,
      waiting: own.filter(({ slug, state }) => !busy.has(slug) && !["merged", "blocked", "handed_over", "later"].includes(state)).length,
      merged: merged.length,
      mergedRecently: merged.filter(({ slug }) => lately.has(slug)).length,
      // What an earlier part of the run merged has no agent time here.
      ...(costs.length > 0 && { agentMin: Math.round(costs.reduce((sum, min) => sum + min, 0) / costs.length) }),
      backends,
    };
  });
  return { at: new Date(now).toISOString(), windowMin: Math.round((end - from) / MIN), hours: whole.hours, recent, whole, load: { recent: machineLoad(samples, from, end), whole: machineLoad(samples, start, end) }, areas, outside, ...(!run.several && { use: { recent: placesUse(run, from, end), whole: placesUse(run, start, end) } }) };
}

/** A boxed table; the first column is text, the others are numbers. A `null` row is a rule. */
export function table(head: readonly string[], rows: readonly (readonly string[] | null)[]): string {
  const widths = head.map((title, i) => Math.max(title.length, ...rows.map((row) => row?.[i]?.length ?? 0)));
  const rule = (left: string, mid: string, right: string) => left + widths.map((w) => "─".repeat(w + 2)).join(mid) + right;
  const line = (cells: readonly string[]) => `│${widths.map((w, i) => ` ${i === 0 ? (cells[i] ?? "").padEnd(w) : (cells[i] ?? "").padStart(w)} `).join("│")}│`;
  return [rule("┌", "┬", "┐"), line(head), rule("├", "┼", "┤"), ...rows.map((row) => (row === null ? rule("├", "┼", "┤") : line(row))), rule("└", "┴", "┘")].join("\n");
}

const bar = (percent: number) => "█".repeat(Math.round(percent / 10)).padEnd(10, "░");

export function renderReport(r: RunReport, title: string): string {
  const both = (label: string, of: (s: RunStats) => string) => [label, of(r.recent), of(r.whole)];
  const perFeature = (value: (s: RunStats) => number) => (s: RunStats) => (s.items.merged === 0 ? "-" : `${Math.round(value(s))} min`);
  const loads = r.load.whole.flatMap((whole) => {
    const recent = r.load.recent.find((l) => l.kind === whole.kind && l.machine === whole.machine);
    const share = (l?: MachineLoad) => (l === undefined ? "-" : `${bar(l.busy)} ${String(l.busy).padStart(3)}%`);
    return whole.kind === "cpu"
      ? [[`CPU busy, ${whole.machine} (${whole.units} threads)`, share(recent), share(whole)]]
      : [[`GPUs in use, ${whole.machine}`, String(recent?.units ?? 0), String(whole.units)], [`GPU busy, ${whole.machine}`, share(recent), share(whole)]];
  });
  const summary = table(["", `last ${r.windowMin} min`, `whole run, ${r.hours} h`], [
    both("agents online, average", (s) => String(s.agents.average)),
    both("agents online, peak", (s) => String(s.agents.peak)),
    both("agent calls that died", (s) => String(s.agents.failed)),
    null,
    both("features merged", (s) => String(s.items.merged)),
    both("features merged per hour", (s) => String(s.items.mergedPerHour)),
    both("agent time per feature, average", perFeature((s) => s.features.averageAgentMin)),
    both("agent time per feature, median", perFeature((s) => s.features.medianAgentMin)),
    both("first agent to merge, average", perFeature((s) => s.features.averageElapsedMin)),
    both("verified to merged, median", (s) => (s.merge.count === 0 ? "-" : `${Math.round(s.merge.medianMin)} min`)),
    null,
    ...(loads.length === 0 ? [["CPU and GPU load", "no samples", "no samples"]] : loads),
  ]);
  const backends = [...new Set(r.areas.flatMap((area) => Object.keys(area.backends)))].sort();
  const sum = (of: (area: AreaProgress) => number) => String(r.areas.reduce((total, area) => total + of(area), 0));
  const progress = table(["area", "working", "waiting", "merged", `last ${r.windowMin} min`, ...backends, "agent min/feature"], [
    ...r.areas.map((area) => [`${area.id}  ${area.name}`, String(area.working), String(area.waiting), String(area.merged), area.mergedRecently === 0 ? "" : `+${area.mergedRecently}`, ...backends.map((b) => String(area.backends[b] ?? 0)), area.agentMin === undefined ? "-" : String(area.agentMin)]),
    null,
    ["all", sum((x) => x.working), sum((x) => x.waiting), sum((x) => x.merged), `+${sum((x) => x.mergedRecently)}`, ...backends.map((b) => sum((x) => x.backends[b] ?? 0)), ""],
  ]);
  const said = [
    ...(r.use?.recent === undefined ? [] : [`Limited by ${r.use.recent.limit}`, `last ${r.windowMin} min, ${usesLine(r.use.recent)}`]),
    ...(r.use?.whole === undefined ? [] : [`whole run, ${usesLine(r.use.whole)}`]),
    ...(r.outside.length === 0 ? [] : [`${r.outside.length} commits on the target branch are not the run's and passed no check of it:`, ...r.outside.slice(-5).map(({ commit, author, subject }) => `  ${commit.slice(0, 9)} ${author}: ${subject}`)]),
  ];
  return `${title}, ${r.at.slice(0, 16).replace("T", " ")} UTC, ${r.whole.agents.now} agents working now\n${said.map((line) => `${line}\n`).join("")}${summary}\n${r.areas.length === 0 ? "" : `${progress}\n`}`;
}
