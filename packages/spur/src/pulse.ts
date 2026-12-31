/**
 * What a run says by itself every few minutes, in one line of its log: how many
 * agents are at work, what was merged and how fast, what waits, the jobs, and what limits it.
 */
import { noFacts, type ItemState } from "./facts.js";
import { placesUse } from "./limit.js";
import type { RunView } from "./runs.js";
import { MIN, runStats } from "./stats.js";

/** `jobs`: those on the run's clusters, with GPUs or without. */
export function pulse(run: RunView, agents: number, windowMin: number, jobs?: { running: number; queued: number }, now: number = Date.now()): string {
  const since = now - windowMin * MIN;
  const use = placesUse(run, Math.max(Date.parse(run.startedAt), since), now);
  const whole = runStats(run, now);
  const recent = runStats(run, now, since);
  const { items, suite, outside } = run.facts ?? noFacts();
  const count = (...states: ItemState[]) => Object.values(items).filter(({ state }) => states.includes(state)).length;
  return [
    `report: ${whole.agents.now} of ${agents} agents at work (${recent.agents.average} on average in the last ${windowMin} min)`,
    `${whole.items.merged} merged in ${whole.hours} h, ${recent.items.merged} in the last ${windowMin} min (${whole.items.mergedPerHour} per hour)`,
    `${count("green")} wait for the merge, ${count("queued")} for a place, ${count("parked")} for something else`,
    count("later") > 0 && `${count("later")} left to another run or for later`,
    suite && `complete suites ${suite.ok ? "passed" : "FAILED"} at ${suite.commit.slice(0, 9)}, ${Math.round((now - Date.parse(suite.at)) / MIN)} min ago`,
    `${count("blocked", "handed_over")} blocked`,
    jobs && `jobs: ${jobs.running} running, ${jobs.queued} waiting for a machine`,
    outside && `${outside.length} commits on the target branch are not the run's`,
    use && `limited by ${use.limit}`,
  ].filter(Boolean).join("; ");
}

/** Calls `say` every `minutes` until the returned function is called; 0 is never. */
export function every(minutes: number, say: () => Promise<void>): () => void {
  if (minutes === 0) return () => undefined;
  const timer = setInterval(() => void say().catch(() => undefined), minutes * MIN);
  timer.unref();
  return () => clearInterval(timer);
}
