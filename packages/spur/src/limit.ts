/**
 * What the places of a run did all the time, and what therefore limits it. A
 * place is one agent the person allowed. Every minute of it an agent works,
 * waits for a job that has no machine yet, or there is none: nothing was ready
 * to be worked on, or the run holds places back until the model service has answered so many. Judged by the
 * share of that time and not by how long a typical wait is: one job in ten
 * that waits long costs more than nine that start at once. Read from the agent
 * calls and the run's facts; nothing is stored.
 */
import { noFacts } from "./facts.js";
import { AGENTS } from "./loop/settings.js";
import type { RunView } from "./runs.js";

/** Shares of the places' time, 0 to 1; together 1. `running`, a part of `working`: jobs of the clusters were running for so many agents. */
export interface PlacesUse {
  working: number;
  running: number;
  queued: number;
  empty: number;
  held: number;
  /** What to change for the run to go faster. */
  limit: string;
}

/** Below this share of the places' time a wait is no bottleneck. */
const MATTERS = 0.1;
const percent = (share: number) => `${Math.round(100 * share)}%`;

export const placesOf = (run: RunView): number => (run.saved?.args as { agents?: number } | undefined)?.agents ?? AGENTS;

/** The average of what each sample says until the next one; what is before the first is not known and does not count. */
function meanOver<T extends { at: string }>(samples: readonly T[], from: number, to: number, value: (sample: T) => number): number | undefined {
  let [sum, time] = [0, 0];
  samples.forEach((sample, i) => {
    const next = samples[i + 1];
    const lasted = Math.min(next === undefined ? to : Date.parse(next.at), to) - Math.max(Date.parse(sample.at), from);
    if (lasted <= 0) return;
    sum += value(sample) * lasted;
    time += lasted;
  });
  return time === 0 ? undefined : sum / time;
}

/** What the places did between two times; undefined before anything can be said. */
export function placesUse(run: RunView, from: number, to: number): PlacesUse | undefined {
  const places = placesOf(run);
  const facts = run.facts ?? noFacts();
  const span = to - from;
  if (span <= 0 || run.agents.length === 0) return undefined;
  const busy = run.agents.reduce((sum, agent) => sum + Math.max(0, Math.min(agent.endedAt === undefined ? to : Date.parse(agent.endedAt), to) - Math.max(Date.parse(agent.startedAt), from)), 0) / span / places;
  const atWork = Math.min(busy, 1);
  // An agent that has a job waits for it; the clusters may have jobs of others too.
  const jobs = (key: "queued" | "running") => (meanOver(facts.jobs ?? [], from, to, (sample) => sample[key]) ?? 0) / places;
  const queued = Math.min(jobs("queued"), atWork);
  const running = Math.min(jobs("running"), atWork - queued);
  const held = Math.min(1 - (meanOver(facts.places ?? [], from, to, ({ size }) => Math.min(size, places)) ?? places) / places, 1 - atWork);
  const empty = Math.max(1 - atWork - held, 0);
  const files = facts.waits.filter(({ kind, to: until }) => kind === "file" && until === undefined).length;
  const causes = [
    { share: queued, text: "the compute machines: agents waited for jobs that had no machine yet, so more machines help and more agents do not" },
    { share: held, text: `the model service: the run lets fewer than its ${places} agents work, as many as the service has answered so far (it starts with half)` },
    { share: empty, text: `the supply of work: places stood empty${files > 0 ? `, and ${files} items wait for a file another one is changing` : ""}` },
  ].sort((a, b) => b.share - a.share);
  const first = causes[0]!;
  const limit = first.share >= MATTERS ? `${first.text} (${percent(first.share)} of the places' time)` : `the work itself: model, builds and tests (${percent(atWork - queued)} of the places' time), so more agents bring more`;
  return { working: atWork - queued, running, queued, empty, held, limit };
}

/** In one line, for the log and the report. */
export const usesLine = ({ working, running, queued, empty, held }: PlacesUse): string =>
  `places: ${percent(working)} at work${running > 0 ? ` (jobs running for ${percent(running)})` : ""}, ${percent(queued)} waiting for a machine, ${percent(empty)} empty, ${percent(held)} held back for the model service`;
