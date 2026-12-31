/**
 * What the places of a run did all the time, and what therefore limits it. A
 * place is one agent the person allowed. Every minute of it an agent works,
 * waits for a job that has no machine yet, or there is none: nothing was ready
 * to be worked on, or the run holds places back until the model service has answered so many. Judged by the
 * share of that time and not by how long a typical wait is: one job in ten
 * that waits long costs more than nine that start at once.
 */
import { noFacts } from "./facts.js";
import { AGENTS } from "./loop/settings.js";
import type { RunView } from "./runs.js";
import { atOnce, spansOf, sum } from "./stats.js";

export type PlacesUse = NonNullable<ReturnType<typeof placesUse>>;

/** Below this share of the places' time a wait is no bottleneck. */
const MATTERS = 0.1;
const percent = (share: number) => `${Math.round(100 * share)}%`;

export const placesOf = (run: RunView): number => (run.saved?.args as { agents?: number } | undefined)?.agents ?? AGENTS;

/** The average of what each sample says until the next one; what is before the first is not known and does not count. */
function meanOver<T extends { at: string }>(samples: readonly T[] | undefined, from: number, to: number, value: (sample: T) => number, unknown: number): number {
  const known = (samples ?? []).map((sample, i, all) => {
    const next = all[i + 1];
    return { sample, lasted: Math.max(0, Math.min(next === undefined ? to : Date.parse(next.at), to) - Math.max(Date.parse(sample.at), from)) };
  });
  const time = sum(known, ({ lasted }) => lasted);
  return time === 0 ? unknown : sum(known, ({ sample, lasted }) => value(sample) * lasted) / time;
}

/** What the places did between two times, as shares of their time that are 1 together; undefined before anything can be said. */
export function placesUse(run: RunView, from: number, to: number) {
  if (to <= from || run.agents.length === 0) return undefined;
  const places = placesOf(run);
  const facts = run.facts ?? noFacts();
  const atWork = Math.min(atOnce(spansOf(run, to), from, to) / places, 1);
  // An agent that has a job waits for it; the clusters may have jobs of others too.
  const queued = Math.min(meanOver(facts.jobs, from, to, (sample) => sample.queued, 0) / places, atWork);
  const working = atWork - queued;
  const held = Math.min(1 - meanOver(facts.places, from, to, ({ size }) => Math.min(size, places), places) / places, 1 - atWork);
  const empty = Math.max(1 - atWork - held, 0);
  const files = facts.waits.filter((wait) => wait.kind === "file" && wait.to === undefined).length;
  const [first] = [
    { share: queued, text: "the compute machines: agents waited for jobs that had no machine yet, so more machines help and more agents do not" },
    { share: held, text: `the model service: the run lets fewer than its ${places} agents work, as many as the service has answered so far (it starts with half)` },
    { share: empty, text: `the supply of work: places stood empty${files > 0 ? `, and ${files} items wait for a file another one is changing` : ""}` },
  ].sort((a, b) => b.share - a.share);
  return {
    working,
    /** A part of `working`: jobs of the clusters were running for so many agents. */
    running: Math.min(meanOver(facts.jobs, from, to, (sample) => sample.running, 0) / places, working),
    queued,
    empty,
    held,
    /** What to change for the run to go faster. */
    limit: first!.share >= MATTERS ? `${first!.text} (${percent(first!.share)} of the places' time)` : `the work itself: model, builds and tests (${percent(working)} of the places' time), so more agents bring more`,
  };
}

/** In one line, for the log and the report. */
export const usesLine = ({ working, running, queued, empty, held }: PlacesUse): string =>
  `places: ${percent(working)} at work${running > 0 ? ` (jobs running for ${percent(running)})` : ""}, ${percent(queued)} waiting for a machine, ${percent(empty)} empty, ${percent(held)} held back for the model service`;
