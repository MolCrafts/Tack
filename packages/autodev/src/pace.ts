/**
 * How fast a run goes, for the top of the Autodev panel: agents at work,
 * what was merged and when, and what the open items wait for. A run that was
 * stopped and carried on counts as one, from its first start.
 */
import { noFacts, type ItemFact } from "./facts.js";
import type { RunBoard, RunView } from "./runs.js";
import { AGENTS } from "./loop/settings.js";
import { runStats, together } from "./stats.js";

const MIN = 60_000;
/** Minutes one bar may stand for. */
const STEPS = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440];
const MOST_SLICES = 48;

export interface Waiting {
  why: string;
  items: { slug: string; since: string; for?: string }[];
}

export interface Pace {
  from: number;
  to: number;
  /** How often it was carried on. */
  restarts: number;
  /** `lastHour`: at the same time, on average. */
  agents: { now: number; places: number; lastHour: number };
  /** `perHour`: over the hours the run was going. */
  merged: { total: number; lastHour: number; perHour: number; hours: number };
  sliceMin: number;
  /** Agents at work on average, and items merged, in each `sliceMin` from `from` on. */
  slices: { agents: number; merged: number }[];
  /** The most first. Of a run that ended: where its open items stood. */
  waiting: Waiting[];
}

/** The run with those it carries on, oldest first. */
export function chainOf(board: Pick<RunBoard, "list">, run: RunView): RunView[] {
  const before = new Map(board.list().flatMap((one) => (one.resumedAs === undefined ? [] : [[one.resumedAs, one] as const])));
  const chain = [run];
  for (let one = before.get(run.id); one !== undefined && !chain.includes(one); one = before.get(one.id)) chain.unshift(one);
  return chain;
}

/** Since when an item is in its state: a restart says every state anew, so as far back as the runs before ended in the same one. */
function sinceOf(chain: readonly RunView[], { slug, state, since }: ItemFact): string {
  let first = since;
  for (const one of chain.slice(0, -1).reverse()) {
    const before = one.facts?.items[slug];
    if (before?.state !== state) break;
    first = before.since;
  }
  return first;
}

function waitingOf(chain: readonly RunView[]): Waiting[] {
  const run = chain.at(-1)!;
  const { items, waits } = run.facts ?? noFacts();
  const files = new Map(waits.flatMap((wait) => (wait.kind === "file" && wait.to === undefined ? [[wait.slug, wait.path!] as const] : [])));
  const busy = new Set(run.agents.flatMap((agent) => (agent.outcome === "running" ? [agent.item] : [])));
  const why = ({ slug, state, asks }: ItemFact): string | undefined => {
    if (state === "queued") return files.has(slug) ? "A file another item is changing" : "A free agent";
    if (state === "writing") return run.status !== "running" ? "In work when it ended" : busy.has(slug) ? undefined : "Its next step";
    if (state === "green") return "The merge";
    if (state === "again") return "Another attempt";
    if (state === "parked") return asks ? "Your answer" : "Another item";
    return undefined;
  };
  const known = Object.values(items);
  return [...Map.groupBy(known, why)]
    .flatMap(([reason, own]) => (reason === undefined ? [] : [{ why: reason, items: own.map((item) => ({ slug: item.slug, since: sinceOf(chain, item), ...(item.state === "queued" && files.has(item.slug) && { for: files.get(item.slug)! }) })).sort((a, b) => a.since.localeCompare(b.since)) }]))
    .sort((a, b) => b.items.length - a.items.length);
}

/** When each item was merged. One that an earlier part merged and a later one took out again does not count. */
export function mergesOf(chain: readonly RunView[]): Map<string, number> {
  const last = chain.at(-1)!.facts?.items ?? {};
  return new Map(chain.flatMap((one) => Object.values(one.facts?.items ?? {})).flatMap(({ slug, mergedAt: at }) => (at === undefined || (last[slug] ?? { state: "merged" }).state !== "merged" ? [] : [[slug, Date.parse(at)] as const])));
}

export function pace(chain: readonly RunView[], now: number = Date.now()): Pace {
  const run = chain.at(-1)!;
  const endOf = (one: RunView) => (one.endedAt === undefined ? now : Date.parse(one.endedAt));
  const from = Date.parse(chain[0]!.startedAt);
  const to = Math.max(endOf(run), from + 1);

  const merges = [...mergesOf(chain).values()];
  const hours = chain.reduce((sum, one) => sum + endOf(one) - Date.parse(one.startedAt), 0) / (60 * MIN);
  const round = (value: number) => Math.round(value * 10) / 10;

  const sliceMin = STEPS.find((step) => (to - from) / (step * MIN) <= MOST_SLICES) ?? Math.ceil((to - from) / MOST_SLICES / MIN);
  const size = sliceMin * MIN;
  const slices = Array.from({ length: Math.ceil((to - from) / size) }, () => ({ agents: 0, merged: 0 }));
  const at = (time: number) => Math.min(slices.length - 1, Math.max(0, Math.floor((time - from) / size)));
  for (const time of merges) slices[at(time)]!.merged += 1;
  for (const one of chain) {
    for (const agent of one.agents) {
      const [start, end] = [Date.parse(agent.startedAt), agent.endedAt === undefined ? endOf(one) : Date.parse(agent.endedAt)];
      for (let i = at(start); i <= at(end); i += 1) {
        const [low, high] = [from + i * size, Math.min(to, from + (i + 1) * size)];
        slices[i]!.agents += Math.max(0, Math.min(end, high) - Math.max(start, low)) / Math.max(high - low, 1);
      }
    }
  }
  const { agents } = runStats(together(chain), now);
  return {
    from,
    to,
    restarts: chain.length - 1,
    agents: { now: agents.now, places: (run.saved?.args as { agents?: number } | undefined)?.agents ?? AGENTS, lastHour: agents.lastHour },
    merged: { total: merges.length, lastHour: merges.filter((time) => time >= to - 60 * MIN).length, perHour: round(merges.length / Math.max(hours, 1 / 60)), hours: round(hours) },
    sliceMin,
    slices: slices.map((slice) => ({ ...slice, agents: round(slice.agents) })),
    waiting: waitingOf(chain),
  };
}
