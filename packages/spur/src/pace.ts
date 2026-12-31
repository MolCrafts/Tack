/**
 * How fast a run goes, for the top of the Spur panel: agents at work,
 * what was merged and when, and what the open items wait for. A run that was
 * stopped and carried on counts as one, from its first start.
 */
import { type ItemFact, noFacts } from "./facts.js";
import { placesOf } from "./limit.js";
import type { RunBoard, RunView } from "./runs.js";
import { atOnce, endOf, mergesOf, MIN, round, spansOf, sum } from "./stats.js";

/** Minutes one bar may stand for. */
const STEPS = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440];
const MOST_SLICES = 48;

export type Pace = ReturnType<typeof pace>;

/** The run with those it carries on, oldest first. */
export function chainOf(board: Pick<RunBoard, "list">, run: RunView): RunView[] {
  const before = board.list().find((one) => one.resumedAs === run.id);
  return before === undefined ? [run] : [...chainOf(board, before), run];
}

/** Since when an item is in its state: a restart says every state anew, so as far back as the runs before ended in the same one. */
function sinceOf(chain: readonly RunView[], { slug, state, since }: ItemFact): string {
  const before = chain.slice(0, -1).map((run) => run.facts?.items[slug]);
  return before[before.findLastIndex((item) => item?.state !== state) + 1]?.since ?? since;
}

/** What the open items wait for, the most first. Of a run that ended: where they stood. */
function waitingOf(chain: readonly RunView[]) {
  const run = chain.at(-1)!;
  const { items, waits } = run.facts ?? noFacts();
  const files = new Map(waits.flatMap((wait) => (wait.kind === "file" && wait.to === undefined ? [[wait.slug, wait.path] as const] : [])));
  const busy = new Set(run.agents.flatMap((agent) => (agent.outcome === "running" ? [agent.item] : [])));
  const why = ({ slug, state, asks }: ItemFact): string | undefined => {
    if (state === "queued") return files.has(slug) ? "A file another item is changing" : "A free agent";
    if (state === "writing") return run.status !== "running" ? "In work when it ended" : busy.has(slug) ? undefined : "Its next step";
    if (state === "green") return "The merge";
    if (state === "again") return "Another attempt";
    if (state === "parked") return asks ? "A decision" : "Another item";
    return undefined;
  };
  return [...Map.groupBy(Object.values(items), why)]
    .flatMap(([reason, own]) => (reason === undefined ? [] : [{ why: reason, items: own.map((item) => ({ slug: item.slug, since: sinceOf(chain, item), for: item.state === "queued" ? files.get(item.slug) : undefined })).sort((a, b) => a.since.localeCompare(b.since)) }]))
    .sort((a, b) => b.items.length - a.items.length);
}

export function pace(chain: readonly RunView[], now: number = Date.now()) {
  const run = chain.at(-1)!;
  const from = Date.parse(chain[0]!.startedAt);
  const to = Math.max(endOf(run, now), from + 1);
  const spans = chain.flatMap((one) => spansOf(one, now));
  const merges = [...mergesOf(chain).values()];
  /** The time the run was going. */
  const hours = sum(chain, (one) => endOf(one, now) - Date.parse(one.startedAt)) / (60 * MIN);

  const sliceMin = STEPS.find((step) => (to - from) / (step * MIN) <= MOST_SLICES) ?? STEPS.at(-1)!;
  const size = sliceMin * MIN;
  const slices = Array.from({ length: Math.ceil((to - from) / size) }, (_, i) => ({ agents: round(atOnce(spans, from + i * size, Math.min(to, from + (i + 1) * size))), merged: 0 }));
  for (const time of merges) slices[Math.min(slices.length - 1, Math.floor((time - from) / size))]!.merged += 1;
  return {
    from,
    to,
    /** `lastHour`: at the same time, on average. */
    agents: { now: run.agents.filter(({ outcome }) => outcome === "running").length, places: placesOf(run), lastHour: round(atOnce(spans, Math.max(from, to - 60 * MIN), to)) },
    /** `perHour`: over the hours the run was going. */
    merged: { total: merges.length, lastHour: merges.filter((time) => time >= to - 60 * MIN).length, perHour: round(merges.length / Math.max(hours, 1 / 60)), hours: round(hours) },
    sliceMin,
    /** Agents at work on average, and items merged, in each `sliceMin` from `from` on. */
    slices,
    waiting: waitingOf(chain),
  };
}
