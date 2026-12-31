/**
 * Where a run's time went, to see what keeps it from going faster: how many
 * agents worked at once, what each step costs and how often it fails, how long
 * items waited for a file another item was changing and for the merge queue, and
 * what a feature costs: the working time of all agents that worked on it, every
 * attempt included. Read from the run's facts and agent calls; nothing is stored.
 */
import { noFacts, type RunFacts, type Wait } from "./facts.js";
import type { RunAgent, RunView } from "./runs.js";

export const MIN = 60_000;
export const round = (value: number) => Math.round(value * 10) / 10;
export const sum = <T>(of: readonly T[], value: (one: T) => number): number => of.reduce((all, one) => all + value(one), 0);
const mean = <T>(of: readonly T[], value: (one: T) => number) => round(sum(of, value) / Math.max(of.length, 1));

/** One agent call in time. */
export interface Span {
  agent: RunAgent;
  from: number;
  to: number;
}

export const endOf = (run: RunView, now: number): number => (run.endedAt === undefined ? now : Date.parse(run.endedAt));

/** An agent that is at work, or was cut off with the process, counts up to the end of its run. */
export const spansOf = (run: RunView, now: number): Span[] =>
  run.agents.map((agent) => ({ agent, from: Date.parse(agent.startedAt), to: agent.endedAt === undefined ? endOf(run, now) : Date.parse(agent.endedAt) }));

export const minutesOf = (spans: readonly Span[]): number => sum(spans, ({ from, to }) => to - from) / MIN;

/** Agents at work at the same time, on average. */
export const atOnce = (spans: readonly Span[], from: number, to: number): number => sum(spans, (one) => Math.max(0, Math.min(one.to, to) - Math.max(one.from, from))) / (to - from);

/** When each item was merged, over the parts of a run that was carried on. One that a later part took out again does not count. */
export function mergesOf(chain: readonly RunView[]): Map<string, number> {
  const last = chain.at(-1)!.facts?.items ?? {};
  return new Map(chain.flatMap((run) => Object.values(run.facts?.items ?? {})).flatMap(({ slug, mergedAt }) => (mergedAt === undefined || (last[slug]?.state ?? "merged") !== "merged" ? [] : [[slug, Date.parse(mergedAt)] as const])));
}

/** Durations in minutes. */
function spread(minutes: number[]) {
  const sorted = minutes.sort((a, b) => a - b);
  const at = (share: number) => round(sorted[Math.floor(sorted.length * share)] ?? 0);
  return { count: sorted.length, medianMin: at(0.5), p90Min: at(0.9), totalMin: round(sum(sorted, (value) => value)) };
}

/** Several runs as one, for what the machine as a whole achieves. An item keeps the name of its run: two runs may take the same one. */
export function together(runs: readonly RunView[]): RunView & { several: true } {
  const parts = runs.map((run) => {
    const named = <T extends { slug: string }>(one: T): T => ({ ...one, slug: `${one.slug} (${run.id.slice(0, 8)})` });
    const { items, waits, ...facts } = run.facts ?? noFacts();
    return {
      agents: run.agents.map((agent) => ({ ...agent, endedAt: agent.endedAt ?? run.endedAt, item: agent.item && named({ slug: agent.item }).slug })),
      facts: { ...facts, items: Object.values(items).map(named), waits: waits.map(named) },
    };
  });
  const facts: RunFacts = {
    ...noFacts(),
    areas: [...new Map(parts.flatMap((part) => part.facts.areas).map((area) => [area.id, area])).values()],
    items: Object.fromEntries(parts.flatMap((part) => part.facts.items).map((item) => [item.slug, item])),
    waits: parts.flatMap((part) => part.facts.waits),
    retries: parts.flatMap((part) => part.facts.retries),
  };
  return {
    ...runs[0]!,
    startedAt: runs.map((run) => run.startedAt).sort()[0]!,
    endedAt: runs.some((run) => run.endedAt === undefined) ? undefined : runs.map((run) => run.endedAt!).sort().at(-1),
    agents: parts.flatMap((part) => part.agents),
    facts,
    several: true,
  };
}

/** What a merged item cost: `agentMin`, the time its agents worked, added up; `elapsedMin`, from its first agent to its merge. */
function featureStats(spans: readonly Span[], mergedAt: ReadonlyMap<string, number>, since: number) {
  const byItem = Map.groupBy(spans, ({ agent }) => agent.item);
  const merged = [...mergedAt]
    .filter(([, at]) => at >= since)
    .map(([slug, at]) => {
      const calls = byItem.get(slug) ?? [];
      return { slug, agentMin: round(minutesOf(calls)), agents: calls.length, elapsedMin: round((at - Math.min(at, ...calls.map(({ from }) => from))) / MIN) };
    });
  const open = [...byItem].filter(([slug]) => slug !== undefined && !mergedAt.has(slug));
  return {
    averageAgentMin: mean(merged, (one) => one.agentMin),
    medianAgentMin: spread(merged.map((one) => one.agentMin)).medianMin,
    averageElapsedMin: mean(merged, (one) => one.elapsedMin),
    averageAgents: mean(merged, (one) => one.agents),
    /** All agent time of the run over its merged items: the census, the merge queue, retries and unfinished items too. */
    allInAgentMin: merged.length === 0 ? 0 : round(minutesOf(spans.filter(({ to }) => to >= since).map((one) => ({ ...one, from: Math.max(one.from, since) }))) / merged.length),
    merged: merged.sort((a, b) => b.agentMin - a.agentMin),
    /** Items an agent works on right now. */
    working: open.filter(([, calls]) => calls.some(({ agent }) => agent.outcome === "running")).map(([slug]) => slug!),
    /** Items with agent time and no merge yet. */
    unfinished: { items: open.length, agentMin: round(sum(open, ([, calls]) => minutesOf(calls))) },
  };
}

export type RunStats = ReturnType<typeof runStats>;

/** With `since`, what happened from then on; an item merged in that time counts with all the work it ever took. */
export function runStats(run: RunView, now: number = Date.now(), since = 0) {
  const start = Math.max(Date.parse(run.startedAt), since);
  const end = Math.max(endOf(run, now), start + 1);
  const hours = (end - start) / (60 * MIN);
  const all = spansOf(run, now);
  const spans = all.filter(({ to }) => to >= start);
  const count = (of: readonly Span[], outcome: RunAgent["outcome"]) => of.filter(({ agent }) => agent.outcome === outcome).length;
  const over = (of: readonly Span[]) => of.filter(({ agent }) => agent.outcome !== "running");

  let [live, peak] = [0, 0];
  for (const [, change] of spans.flatMap(({ from, to }) => [[from, 1], [to, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1])) peak = Math.max(peak, (live += change));

  const { waits, retries } = run.facts ?? noFacts();
  const mergedAt = mergesOf([run]);
  const features = featureStats(all, mergedAt, start);
  // What still waits counts up to now.
  const lasted = (of: readonly Wait[]) => spread(of.filter(({ to }) => to === undefined || Date.parse(to) >= start).map(({ from, to }) => ((to === undefined ? end : Date.parse(to)) - Date.parse(from)) / MIN));
  const files = waits.filter(({ kind }) => kind === "file");
  return {
    hours: round(hours),
    /** `average`: agents at work at the same time, over the whole run; `lastHour`: over its last hour; `callMin`: how long one agent works. */
    agents: { lastHour: round(atOnce(all, Math.max(start, end - 60 * MIN), end)), callMin: round(minutesOf(over(spans)) / Math.max(over(spans).length, 1)), started: spans.length, failed: count(spans, "failed"), average: round(atOnce(all, start, end)), peak, now: count(all, "running") },
    items: { merged: features.merged.length, mergedPerHour: round(features.merged.length / hours), retries: retries.filter((at) => Date.parse(at) >= start).length },
    features,
    steps: [...Map.groupBy(spans, ({ agent }) => agent.label.split("-")[0]!)]
      .map(([step, calls]) => {
        const { medianMin, p90Min } = spread(over(calls).map((one) => minutesOf([one])));
        return { step, calls: calls.length, running: count(calls, "running"), failed: count(calls, "failed"), medianMin, p90Min, totalMin: round(minutesOf(calls)) };
      })
      .sort((a, b) => b.totalMin - a.totalMin),
    /** Waits for a file another item was changing, `still` of them going on, and the files most waited for. */
    files: { ...lasted(files), still: files.filter(({ to }) => to === undefined).length, hot: [...Map.groupBy(files, ({ path }) => path!)].map(([path, own]) => ({ path, items: own.length })).sort((a, b) => b.items - a.items).slice(0, 8) },
    /** From an item's green verdict to the end of the merge round that took it. */
    merge: lasted(waits.filter(({ kind }) => kind === "merge")),
  };
}

export function renderStats({ hours, agents, items, features, steps, files, merge }: RunStats): string {
  const wait = (w: RunStats["merge"]) => `${w.count} waits, median ${w.medianMin} min, p90 ${w.p90Min} min, ${w.totalMin} min in all`;
  return [
    `${hours} h; agents at once: ${agents.average} on average, ${agents.lastHour} in the last hour, ${agents.now} now, ${agents.peak} at peak`,
    `agent calls: ${agents.started} started, ${agents.failed} died, ${agents.callMin} min each on average`,
    `items merged ${items.merged} (${items.mergedPerHour}/h), ${items.retries} further attempts`,
    items.merged === 0
      ? `agent time per feature: none merged yet`
      : `agent time per feature: ${features.averageAgentMin} min on average (median ${features.medianAgentMin}), ${features.averageAgents} agents, ${features.averageElapsedMin} min from first agent to merge; ${features.allInAgentMin} min with everything else the run did`,
    ...features.merged.slice(0, 20).map((f) => `  ${String(f.agentMin).padStart(6)} min  ${String(f.agents).padStart(2)} agents  ${String(f.elapsedMin).padStart(6)} min to merge  ${f.slug}`),
    `unfinished: ${features.unfinished.items} items, ${features.unfinished.agentMin} min of agent time so far`,
    "",
    "step         calls  running  died  median   p90  total (min)",
    ...steps.map((t) => `${t.step.padEnd(12)} ${String(t.calls).padStart(5)} ${String(t.running).padStart(8)} ${String(t.failed).padStart(5)} ${String(t.medianMin).padStart(7)} ${String(t.p90Min).padStart(5)} ${String(t.totalMin).padStart(6)}`),
    "",
    `files another item was changing: ${wait(files)}; waiting now ${files.still}`,
    ...files.hot.map((h) => `  ${h.items} x ${h.path}`),
    `green to merged: ${wait(merge)}`,
    "",
  ].join("\n");
}
