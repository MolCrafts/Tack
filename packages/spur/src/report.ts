/**
 * `tack spur report`: the few numbers a person who left the run alone wants
 * now and then, as tables: the last stretch beside the whole run, the machines,
 * and how far each area is. `stats` has the detail behind them.
 */
import { noFacts } from "./facts.js";
import { placesUse, usesLine } from "./limit.js";
import { type LoadSample, machineLoad, type MachineLoad } from "./load.js";
import type { RunView } from "./runs.js";
import { endOf, MIN, runStats, type RunStats, sum } from "./stats.js";

export type RunReport = ReturnType<typeof runReport>;

export function runReport(run: RunView & { several?: true }, samples: readonly LoadSample[], windowMin: number, now: number = Date.now()) {
  const start = Date.parse(run.startedAt);
  const end = endOf(run, now);
  const from = Math.max(start, end - windowMin * MIN);
  const whole = runStats(run, now);
  const recent = runStats(run, now, from);

  const { areas, items, outside = [] } = run.facts ?? noFacts();
  const done = new Map(whole.features.merged.map((f) => [f.slug, f.agentMin]));
  const lately = new Set(recent.features.merged.map((f) => f.slug));
  const busy = new Set(whole.features.working);
  return {
    at: new Date(now).toISOString(),
    windowMin: Math.round((end - from) / MIN),
    hours: whole.hours,
    recent,
    whole,
    load: { recent: machineLoad(samples, from, end), whole: machineLoad(samples, start, end) },
    areas: areas.map(({ id, name }) => {
      const own = Object.values(items).filter((item) => item.area === id);
      const merged = own.filter((item) => item.state === "merged");
      // What an earlier part of the run merged has no agent time here.
      const costs = merged.flatMap(({ slug }) => done.get(slug) ?? []);
      return {
        id,
        name,
        /** Items an agent is working on, items that wait for the next step, items merged. */
        working: own.filter(({ slug }) => busy.has(slug)).length,
        waiting: own.filter(({ slug, state }) => !busy.has(slug) && !["merged", "blocked", "handed_over", "later"].includes(state)).length,
        merged: merged.length,
        mergedRecently: merged.filter(({ slug }) => lately.has(slug)).length,
        /** Average agent time per merged item; undefined before the first. */
        agentMin: costs.length > 0 ? Math.round(sum(costs, (min) => min) / costs.length) : undefined,
        /** Merged items per backend. */
        backends: Object.fromEntries([...Map.groupBy(merged.flatMap((item) => item.backends), (backend) => backend)].map(([backend, of]) => [backend, of.length])),
      };
    }),
    /** Commits on the target branch that the run did not make. */
    outside,
    /** What the places did, and what limits the run; of one run only. */
    use: run.several ? undefined : { recent: placesUse(run, from, end), whole: placesUse(run, start, end) },
  };
}

/** A boxed table; the first column is text, the others are numbers. A `null` row is a rule. */
export function table(head: readonly string[], rows: readonly (readonly string[] | null)[]): string {
  const widths = head.map((title, i) => Math.max(title.length, ...rows.map((row) => row?.[i]!.length ?? 0)));
  const rule = (left: string, mid: string, right: string) => left + widths.map((w) => "─".repeat(w + 2)).join(mid) + right;
  const line = (cells: readonly string[]) => `│${widths.map((w, i) => ` ${i === 0 ? cells[i]!.padEnd(w) : cells[i]!.padStart(w)} `).join("│")}│`;
  return [rule("┌", "┬", "┐"), ...[head, null, ...rows].map((row) => (row === null ? rule("├", "┼", "┤") : line(row))), rule("└", "┴", "┘")].join("\n");
}

const share = (load?: MachineLoad) => (load === undefined ? "-" : `${"█".repeat(Math.round(load.busy / 10)).padEnd(10, "░")} ${String(load.busy).padStart(3)}%`);

export function renderReport({ at, windowMin, hours, recent, whole, load, areas, outside, use }: RunReport, title: string): string {
  const both = (label: string, of: (s: RunStats) => string | number) => [label, String(of(recent)), String(of(whole))];
  const perFeature = (label: string, value: (s: RunStats) => number) => both(label, (s) => (s.items.merged === 0 ? "-" : `${Math.round(value(s))} min`));
  const loads = load.whole.flatMap((all) => {
    const lately = load.recent.find((one) => one.kind === all.kind && one.machine === all.machine);
    return all.kind === "cpu"
      ? [[`CPU busy, ${all.machine} (${all.units} threads)`, share(lately), share(all)]]
      : [[`GPUs in use, ${all.machine}`, String(lately?.units ?? 0), String(all.units)], [`GPU busy, ${all.machine}`, share(lately), share(all)]];
  });
  const summary = table(["", `last ${windowMin} min`, `whole run, ${hours} h`], [
    both("agents online, average", (s) => s.agents.average),
    both("agents online, peak", (s) => s.agents.peak),
    both("agent calls that died", (s) => s.agents.failed),
    null,
    both("features merged", (s) => s.items.merged),
    both("features merged per hour", (s) => s.items.mergedPerHour),
    perFeature("agent time per feature, average", (s) => s.features.averageAgentMin),
    perFeature("agent time per feature, median", (s) => s.features.medianAgentMin),
    perFeature("first agent to merge, average", (s) => s.features.averageElapsedMin),
    both("verified to merged, median", (s) => (s.merge.count === 0 ? "-" : `${Math.round(s.merge.medianMin)} min`)),
    null,
    ...(loads.length === 0 ? [["CPU and GPU load", "no samples", "no samples"]] : loads),
  ]);
  const backends = [...new Set(areas.flatMap((area) => Object.keys(area.backends)))].sort();
  const row = (name: string, of: RunReport["areas"], agentMin: string) => {
    const total = (value: (area: RunReport["areas"][number]) => number) => String(sum(of, value));
    const recently = total((area) => area.mergedRecently);
    return [name, total((area) => area.working), total((area) => area.waiting), total((area) => area.merged), recently === "0" ? "" : `+${recently}`, ...backends.map((b) => total((area) => area.backends[b] ?? 0)), agentMin];
  };
  return [
    `${title}, ${at.slice(0, 16).replace("T", " ")} UTC, ${whole.agents.now} agents working now`,
    ...(use?.recent === undefined ? [] : [`Limited by ${use.recent.limit}`, `last ${windowMin} min, ${usesLine(use.recent)}`]),
    ...(use?.whole === undefined ? [] : [`whole run, ${usesLine(use.whole)}`]),
    ...(outside.length === 0 ? [] : [`${outside.length} commits on the target branch are not the run's and passed no check of it:`, ...outside.slice(-5).map(({ commit, author, subject }) => `  ${commit.slice(0, 9)} ${author}: ${subject}`)]),
    summary,
    ...(areas.length === 0 ? [] : [table(["area", "working", "waiting", "merged", `last ${windowMin} min`, ...backends, "agent min/feature"], [...areas.map((area) => row(`${area.id}  ${area.name}`, [area], String(area.agentMin ?? "-"))), null, row("all", areas, "")])]),
    "",
  ].join("\n");
}
