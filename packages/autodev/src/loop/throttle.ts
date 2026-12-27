/**
 * How many agents work at once. The person gives the most; when the model
 * service leaves too many requests without an answer, fewer agents finish more.
 */

/** Model requests: served, and without an answer. */
export interface Traffic {
  served: number;
  lost: number;
}

/** Minutes between two looks. */
export const WINDOW_MIN = 5;

/** Requests in a window below which it says nothing. */
const ENOUGH = 20;

export function nextSize({ size, limit, served, lost, finished, finishedBefore }: Traffic & { size: number; limit: number; finished: number; finishedBefore: number }): number {
  if (served + lost < ENOUGH) return size;
  const rate = lost / (served + lost);
  // Many lost, but more steps finished than before: the agents still pay for themselves.
  if (rate > 0.2 && finished <= finishedBefore) return Math.max(Math.floor(size * 0.85), Math.min(4, limit));
  return rate < 0.1 ? Math.min(Math.ceil(size * 1.1), limit) : size;
}
