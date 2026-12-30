/**
 * What a run says by itself every few minutes, in one line of its log: how many
 * agents are at work, what was merged and how fast, what waits, the jobs, and what limits it.
 */
import { placesUse } from "./limit.js";
import type { RunView } from "./runs.js";
import { runStats } from "./stats.js";

const MIN = 60_000;

/** Jobs on the run's clusters, with GPUs or without. */
export interface ClusterJobs {
  running: number;
  queued: number;
}

export function pulse(run: RunView, agents: number, windowMin: number, jobs?: ClusterJobs, now: number = Date.now()): string {
  const use = placesUse(run, Math.max(Date.parse(run.startedAt), now - windowMin * MIN), now);
  const whole = runStats(run, now);
  const recent = runStats(run, now, now - windowMin * MIN);
  const items = Object.values(run.facts?.items ?? {});
  const count = (...states: string[]) => items.filter((item) => states.includes(item.state)).length;
  return [
    `report: ${whole.agents.now} of ${agents} agents at work (${recent.agents.average} on average in the last ${windowMin} min)`,
    `${whole.items.merged} merged in ${whole.hours} h, ${recent.items.merged} in the last ${windowMin} min (${whole.items.mergedPerHour} per hour)`,
    `${count("green")} wait for the merge, ${count("queued")} for a place, ${count("parked")} for something else`,
    ...(count("later") > 0 ? [`${count("later")} left to another run or for later`] : []),
    ...(run.facts?.suite === undefined ? [] : [`complete suites ${run.facts.suite.ok ? "passed" : "FAILED"} at ${run.facts.suite.commit.slice(0, 9)}, ${Math.round((now - Date.parse(run.facts.suite.at)) / MIN)} min ago`]),
    `${count("blocked", "handed_over")} blocked`,
    ...(jobs === undefined ? [] : [`jobs: ${jobs.running} running, ${jobs.queued} waiting for a machine`]),
    ...(run.facts?.outside === undefined ? [] : [`${run.facts.outside.length} commits on the target branch are not the run's`]),
    ...(use === undefined ? [] : [`limited by ${use.limit}`]),
  ].join("; ");
}

/** Calls `say` every `minutes` until the returned function is called; 0 is never. */
export function every(minutes: number, say: () => Promise<void>): () => void {
  if (minutes === 0) return () => undefined;
  const timer = setInterval(() => void say().catch(() => undefined), minutes * MIN);
  timer.unref();
  return () => clearInterval(timer);
}
