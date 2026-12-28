/**
 * How many agents work at once. The person gives the most; when the model
 * service leaves too many requests without an answer, fewer agents finish more.
 */

/** Model requests: served, and without an answer. */
export interface Traffic {
  served: number;
  lost: number;
}

/** Whether this subagent provider says how each model request went (the event `tack/model-request`): only @tack/codex does. Without that nothing would ever give a run its other half. */
export const reportsTraffic = (provider: string): boolean => provider === "codex";

/** Minutes between two looks. */
export const WINDOW_MIN = 5;

/** Requests in a window below which it says nothing. */
const ENOUGH = 20;

/** How many begin: a service that all of them meet at once answers nobody. */
export const firstSize = (limit: number): number => Math.ceil(limit / 2);

/** `crowded` is the size at which requests were last lost, if they ever were. */
export function nextSize({ size, limit, served, lost, finished, finishedBefore, crowded }: Traffic & { size: number; limit: number; finished: number; finishedBefore: number; crowded?: number }): number {
  if (served + lost < ENOUGH) return size;
  const rate = lost / (served + lost);
  // Many lost, but more steps finished than before: the agents still pay for themselves.
  // What is lost is asked again, which crowds the service further: go down by as much as was lost, at once.
  if (rate > 0.2 && finished <= finishedBefore) return Math.max(Math.floor(size * Math.max(0.5, Math.min(0.85, 1 - rate))), Math.min(4, limit));
  if (rate >= 0.1) return size;
  // Quickly up to where it was never crowded, and one at a time near the size at which it was.
  const up = Math.ceil(size * (crowded === undefined ? 1.25 : 1.1));
  return Math.min(crowded !== undefined && up > crowded * 0.85 ? Math.max(size + 1, Math.floor(crowded * 0.85)) : up, limit);
}
