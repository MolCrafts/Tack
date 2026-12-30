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
  const enough = Math.min(ENOUGH, Math.max(6, size * 2));
  if (total < enough) return size;
  const rate = lost / total;
  // Many lost, but more steps finished than before: the agents still pay for themselves.
  // What is lost is asked again, which crowds the service further: go down by as much as was lost, at once.
  if (rate > 0.2 && finished <= finishedBefore) return Math.max(Math.floor(size * Math.max(0.5, Math.min(0.85, 1 - rate))), Math.min(limit <= 4 ? 2 : 4, limit));
  if (rate >= 0.1) return size;
  // Quickly up to where it was never crowded, and one at a time near the size at which it was.
  const up = Math.ceil(size * (crowded === undefined ? 1.25 : 1.1));
  return Math.min(crowded !== undefined && up > crowded * 0.85 ? Math.max(size + 1, Math.floor(crowded * 0.85)) : up, limit);
}

/**
 * Pick a sticky remote cluster for an item: reuse its prior cluster when still open
 * (preserving incremental build caches), otherwise pick the open cluster with the
 * lowest live `(running + queued)` load (falling back to a deterministic slug hash).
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
    chosen = [...candidates].sort((a, b) => {
      const la = load.get(a);
      const lb = load.get(b);
      const scoreA = la ? la.running + la.queued : Number.MAX_SAFE_INTEGER;
      const scoreB = lb ? lb.running + lb.queued : Number.MAX_SAFE_INTEGER;
      return scoreA - scoreB;
    })[0]!;
  } else {
    let hash = 0;
    for (let i = 0; i < slug.length; i += 1) hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
    chosen = candidates[hash % candidates.length]!;
  }
  assigned.set(slug, chosen);
  return chosen;
}
