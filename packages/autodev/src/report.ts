/**
 * `tack autodev report`: the few numbers a person who left the run alone wants
 * now and then, as tables: the last stretch beside the whole run, the machines,
 * and how far each area is. `stats` has the detail behind them.
 */
import { type LoadSample, machineLoad, type MachineLoad } from "./load.js";
import type { RunView } from "./runs.js";
import type { SlotUse } from "./slot.js";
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
}

const MIN = 60_000;

export function runReport(run: RunView, slots: readonly SlotUse[], samples: readonly LoadSample[], windowMin: number, now: number = Date.now()): RunReport {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt === undefined ? now : Date.parse(run.endedAt);
  const from = Math.max(start, end - windowMin * MIN);
  const whole = runStats(run, slots, now);
  const recent = runStats(run, slots, now, from);

  const names = new Map<string, string>();
  const items = new Map<string, { area: string; backends: string[] }>();
  const gone = new Set<string>();
  for (const { kind, text } of run.lines) {
    if (kind !== "log") continue;
    if (text.startsWith("areas ")) for (const pair of text.slice(6).split("; ")) names.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    const queued = /^queued (\S+): area (\S+), backends (\S+)$/.exec(text);
    if (queued) items.set(queued[1]!, { area: queued[2]!, backends: queued[3]!.split("+") });
    // `<slug>: <why>` is an item's last word, unless it goes on.
    const last = /^(\S+): (?!green \(|continues next |verification red)/.exec(text);
    if (last) gone.add(last[1]!);
  }
  const done = new Map(whole.features.merged.map((f) => [f.slug, f]));
  const lately = new Set(recent.features.merged.map((f) => f.slug));
  const busy = new Set(whole.features.working);
  const areas = [...names].map(([id, name]): AreaProgress => {
    const own = [...items].filter(([, item]) => item.area === id);
    const merged = own.filter(([slug]) => done.has(slug));
    const backends: Record<string, number> = {};
    for (const [, item] of merged) for (const backend of item.backends) backends[backend] = (backends[backend] ?? 0) + 1;
    return {
      id,
      name,
      working: own.filter(([slug]) => busy.has(slug)).length,
      waiting: own.filter(([slug]) => !busy.has(slug) && !done.has(slug) && !gone.has(slug)).length,
      merged: merged.length,
      mergedRecently: merged.filter(([slug]) => lately.has(slug)).length,
      ...(merged.length > 0 && { agentMin: Math.round(merged.reduce((sum, [slug]) => sum + done.get(slug)!.agentMin, 0) / merged.length) }),
      backends,
    };
  });
  return { at: new Date(now).toISOString(), windowMin: Math.round((end - from) / MIN), hours: whole.hours, recent, whole, load: { recent: machineLoad(samples, from, end), whole: machineLoad(samples, start, end) }, areas };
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
    both("builds at once, average", (s) => String(s.builds.averageAtOnce)),
    both("wait for a build slot, p90", (s) => (s.builds.count === 0 ? "-" : `${s.builds.p90Min} min`)),
    ...(loads.length === 0 ? [["CPU and GPU load", "no samples", "no samples"]] : loads),
  ]);
  const backends = [...new Set(r.areas.flatMap((area) => Object.keys(area.backends)))].sort();
  const sum = (of: (area: AreaProgress) => number) => String(r.areas.reduce((total, area) => total + of(area), 0));
  const progress = table(["area", "working", "waiting", "merged", `last ${r.windowMin} min`, ...backends, "agent min/feature"], [
    ...r.areas.map((area) => [`${area.id}  ${area.name}`, String(area.working), String(area.waiting), String(area.merged), area.mergedRecently === 0 ? "" : `+${area.mergedRecently}`, ...backends.map((b) => String(area.backends[b] ?? 0)), area.agentMin === undefined ? "-" : String(area.agentMin)]),
    null,
    ["all", sum((x) => x.working), sum((x) => x.waiting), sum((x) => x.merged), `+${sum((x) => x.mergedRecently)}`, ...backends.map((b) => sum((x) => x.backends[b] ?? 0)), ""],
  ]);
  return `${title}, ${r.at.slice(0, 16).replace("T", " ")} UTC, ${r.whole.agents.now} agents working now\n${summary}\n${r.areas.length === 0 ? "" : `${progress}\n`}`;
}
