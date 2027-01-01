/**
 * How many agents work at once, and which remote cluster each item runs on.
 * The person gives the most; when the model service leaves too many requests
 * without an answer, fewer agents finish more.
 */

/** Model requests: served, and without an answer. */
export interface Traffic {
  served: number;
  lost: number;
}

/** Live queue depth and availability of one compute cluster. */
export interface ClusterStatus {
  running: number;
  queued: number;
  open: boolean;
  /** What molq gives out of it, where molq knows: how big it is. */
  cpus?: number;
  memoryGib?: number;
  gpus?: number;
}

/** Asks how big the clusters are and what is on them now. */
export async function look({ state, deps }: { state: { clusterLoad: Map<string, ClusterStatus> }; deps: { clusterLoad?(): Promise<Record<string, ClusterStatus>> } }): Promise<void> {
  if (deps.clusterLoad !== undefined) state.clusterLoad = new Map(Object.entries(await deps.clusterLoad()));
}

/** How full each cluster is: the jobs there now and the items it was given, which have none yet when many begin at once, by its size. */
export function pressures(clusters: readonly string[], load: ReadonlyMap<string, ClusterStatus>, assigned: ReadonlyMap<string, string>): Map<string, number> {
  const sizes = clusters.map((name) => load.get(name)?.cpus ?? NaN);
  const most = Math.max(...sizes);
  return new Map(clusters.map((name, i) => {
    const { running = 0, queued = 0 } = load.get(name) ?? {};
    const items = [...assigned.values()].filter((one) => one === name).length;
    // Where one of them does not say how big it is, they count as alike.
    return [name, (running + queued + items) / (sizes[i]! / most || 1)];
  }));
}

/** Whether this subagent provider says how each model request went (the event `tack/model-request`): only @tack/codex does. Without that nothing would ever give a run its other half. */
export const reportsTraffic = (provider: string): boolean => provider === "codex";

/** Minutes between two looks. */
export const WINDOW_MIN = 5;

/** Requests in a window below which it says nothing (for high concurrency; scales down for small runs). */
const ENOUGH = 20;

/** How many begin: a service that all of them meet at once answers nobody. */
export const firstSize = (limit: number): number => Math.ceil(limit / 2);

/** `crowded` is the size at which requests were last lost, if they ever were; `silent`: calls in a row without an answer. */
export function nextSize({ size, limit, served, lost, finished, finishedBefore, crowded, silent }: Traffic & { size: number; limit: number; finished: number; finishedBefore: number; crowded?: number; silent: number }): number {
  const total = served + lost;
  const rate = lost / total;
  // Nobody answers any more: down at once, without waiting for a full window.
  if (silent >= 3 && lost >= 3 && rate >= 0.5) return Math.max(Math.floor(size * 0.7), Math.min(2, limit));
  // Long steps ask seldom: a window in which all of a few requests were answered speaks for more, not for waiting.
  if (lost > 0 || served === 0) {
    if (total < Math.min(ENOUGH, Math.max(6, size * 2))) return size;
    // Many lost, but more steps finished than before: the agents still pay for themselves.
    // What is lost is asked again, which crowds the service further: go down by as much as was lost, at once.
    if (rate > 0.2 && finished <= finishedBefore) return Math.max(Math.floor(size * Math.max(0.5, Math.min(0.85, 1 - rate))), Math.min(limit <= 4 ? 2 : 4, limit));
    if (rate >= 0.1) return size;
  }
  // Quickly up to where it was never crowded, and one at a time near the size at which it was.
  const up = Math.ceil(size * (crowded === undefined ? 1.25 : 1.1));
  return Math.min(crowded !== undefined && up > crowded * 0.85 ? Math.max(size + 1, Math.floor(crowded * 0.85)) : up, limit);
}

/**
 * The clusters for an item: with GPUs where it needs one, else without, so that no GPU is taken, or its machine opened, for work
 * on the CPU alone. That goes to a GPU machine only when no other answers. One that does not say what it has counts as either.
 */
export function suited(clusters: readonly string[], load: ReadonlyMap<string, ClusterStatus>, gpu: boolean): readonly string[] {
  const fit = clusters.filter((name) => { const gpus = load.get(name)?.gpus; return gpus === undefined || gpus > 0 === gpu; });
  const open = (name: string) => load.get(name)?.open !== false;
  return fit.length === 0 || (!gpu && !fit.some(open) && clusters.some(open)) ? clusters : fit;
}

/** The cluster an item runs on: the one it had, whose builds are there, as long as that is open; else the open one with the least on it for its size. */
export function pickCluster(slug: string, clusters: readonly string[], load: ReadonlyMap<string, ClusterStatus>, assigned: Map<string, string>): string {
  const open = clusters.filter((name) => load.get(name)?.open !== false);
  const candidates = open.length > 0 ? open : clusters;
  const before = assigned.get(slug);
  if (before !== undefined && candidates.includes(before)) return before;
  const pressure = pressures(candidates, load, assigned);
  const chosen = candidates.reduce((best, name) => (pressure.get(name)! < pressure.get(best)! ? name : best));
  assigned.set(slug, chosen);
  return chosen;
}
