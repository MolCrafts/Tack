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
}

/** Put into `load` how big the clusters are and what is on them now; false when nobody could say, and `load` stays as it was. */
export async function look(load: Map<string, ClusterStatus>, ask: (() => Promise<Record<string, ClusterStatus> | undefined>) | undefined): Promise<boolean> {
  const snapshot = await ask?.().catch(() => undefined);
  if (snapshot === undefined) return false;
  load.clear();
  for (const [name, info] of Object.entries(snapshot)) load.set(name, info);
  return true;
}

/** How full each cluster is: the jobs there now and the items it was given, which have none yet when many begin at once, by its size. */
export function pressures(clusters: readonly string[], load: ReadonlyMap<string, ClusterStatus>, assigned: ReadonlyMap<string, string>): Map<string, number> {
  const sizes = clusters.map((name) => load.get(name)?.cpus);
  const known = sizes.every((size) => size !== undefined);
  const items = [...assigned.values()];
  return new Map(clusters.map((name, i) => {
    const live = load.get(name);
    return [name, ((live ? live.running + live.queued : 0) + items.filter((one) => one === name).length) / (known ? Math.max(1, sizes[i]!) / Math.max(...sizes.map((size) => size!)) : 1)];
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

/** `crowded` is the size at which requests were last lost, if they ever were. */
export function nextSize({ size, limit, served, lost, finished, finishedBefore, crowded, burstLost }: Traffic & { size: number; limit: number; finished: number; finishedBefore: number; crowded?: number; burstLost?: number }): number {
  const total = served + lost;
  // Fast drop on a sudden burst of consecutive failures without waiting for a full 5-minute window.
  if (burstLost !== undefined && burstLost >= 3 && lost >= 3 && total > 0 && lost / total >= 0.5) {
    return Math.max(Math.floor(size * 0.7), Math.min(2, limit));
  }
  // Quickly up to where it was never crowded, and one at a time near the size at which it was.
  const more = () => {
    const up = Math.ceil(size * (crowded === undefined ? 1.25 : 1.1));
    return Math.min(crowded !== undefined && up > crowded * 0.85 ? Math.max(size + 1, Math.floor(crowded * 0.85)) : up, limit);
  };
  // Long steps ask seldom: a window in which all of a few requests were answered speaks for more, not for waiting.
  if (served > 0 && lost === 0) return more();
  const enough = Math.min(ENOUGH, Math.max(6, size * 2));
  if (total < enough) return size;
  const rate = lost / total;
  // Many lost, but more steps finished than before: the agents still pay for themselves.
  // What is lost is asked again, which crowds the service further: go down by as much as was lost, at once.
  if (rate > 0.2 && finished <= finishedBefore) return Math.max(Math.floor(size * Math.max(0.5, Math.min(0.85, 1 - rate))), Math.min(limit <= 4 ? 2 : 4, limit));
  if (rate >= 0.1) return size;
  return more();
}

/**
 * Pick a sticky remote cluster for an item: reuse its prior cluster when still open
 * (preserving incremental build caches), otherwise pick the open cluster with the
 * least on it for its size (falling back to a deterministic slug hash).
 */
export function pickCluster(
  slug: string,
  clusters: readonly string[],
  load: ReadonlyMap<string, ClusterStatus>,
  assigned: Map<string, string>,
): string | undefined {
  if (clusters.length === 0) return undefined;
  if (clusters.length === 1) return clusters[0];
  const prev = assigned.get(slug);
  if (prev !== undefined && clusters.includes(prev) && load.get(prev)?.open !== false) return prev;
  const open = clusters.filter((name) => load.get(name)?.open !== false);
  const candidates = open.length > 0 ? open : clusters;
  let chosen: string;
  if (candidates.some((name) => load.has(name))) {
    const pressure = pressures(candidates, load, assigned);
    const score = (name: string) => (load.has(name) ? pressure.get(name)! : Number.MAX_SAFE_INTEGER);
    chosen = [...candidates].sort((a, b) => score(a) - score(b))[0]!;
  } else {
    let hash = 0;
    for (let i = 0; i < slug.length; i += 1) hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
    chosen = candidates[hash % candidates.length]!;
  }
  assigned.set(slug, chosen);
  return chosen;
}
