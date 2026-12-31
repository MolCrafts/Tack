/**
 * How far a spur run has come, from its facts (./facts.ts) and its agent
 * calls. Nothing here is stored; the Spur views and the progress samples
 * the recorder writes for molab both come from this.
 *
 * Every phase of the run gets its progress. The item steps count the items
 * through that step, over every item the run took; the others count calls.
 */
import { type ItemFact, noFacts, RESTS } from "./facts.js";
import type { RunAgent, RunView } from "./runs.js";

export interface ItemProgress extends Omit<ItemFact, "state"> {
  /** `unfinished`: the run ended before the item did. */
  state: ItemFact["state"] | "unfinished";
  /** The steps the item is through in this attempt. */
  through: string[];
}

export type RunProgress = ReturnType<typeof runProgress>;

/** The steps every item goes through, in order. */
export const ITEM_STEPS: readonly string[] = ["Implement", "Review"];
const OVER: ReadonlySet<ItemFact["state"]> = new Set(["merged", "handed_over", "blocked"]);

/** The steps an item is through: all of them when it rests, else those before the step its latest calls are at. */
function through(item: ItemFact, calls: readonly RunAgent[]): string[] {
  if (RESTS.has(item.state)) return [...ITEM_STEPS];
  const own = calls.filter((call) => item.state === "queued" || call.startedAt >= item.since);
  // Worker and reviewer take turns: only the end of the last one says that it is through.
  return ITEM_STEPS.slice(0, Math.max(0, ...own.map(({ phase }) => ITEM_STEPS.indexOf(phase!))));
}

export function runProgress(run: Pick<RunView, "phases" | "agents" | "status" | "facts">) {
  const { backends, maxRounds, round, items: known } = run.facts ?? noFacts();
  const byItem = Map.groupBy(run.agents, (agent) => agent.item);
  const byPhase = Map.groupBy(run.agents, (agent) => agent.phase);
  const items = Object.values(known).map((item): ItemProgress => ({
    ...item,
    state: run.status === "running" || OVER.has(item.state) ? item.state : "unfinished",
    through: through(item, byItem.get(item.slug) ?? []),
  }));
  const phases = run.phases.map(({ title: phase }) => {
    if (ITEM_STEPS.includes(phase)) return { phase, wave: round, current: items.filter((item) => item.through.includes(phase)).length, total: items.length, unit: "items" };
    const calls = byPhase.get(phase) ?? [];
    return { phase, wave: round, current: calls.filter(({ outcome }) => outcome !== "running").length, total: calls.length, unit: "calls" };
  });
  /** `wave`: the last census round. */
  return { wave: round, maxWaves: maxRounds, backends, phases, items };
}
