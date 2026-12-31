/**
 * The run's places: at most as many agents work at once as it was given, and a free
 * place goes to the waiting call that matters most, not the one that asked
 * first. So the merge queue and the census need no places kept empty for them:
 * they take the next one that frees.
 */
interface Waiter {
  rank: number;
  start(): void;
}

export class Places {
  private taken = 0;
  private readonly waiting: Waiter[] = [];
  private drained?: () => void;

  constructor(private most: number) {}

  /** How many may be taken now. */
  get size(): number {
    return this.most;
  }

  /** More places start whoever waits; fewer let the steps under way finish. */
  resize(size: number): void {
    this.most = size;
    while (this.taken < this.most && this.drained === undefined && this.waiting.length > 0) {
      this.taken += 1;
      this.waiting.shift()!.start();
    }
  }

  get free(): number {
    return Math.max(this.most - this.taken, 0);
  }

  /** Resolves once a place is taken. Lower ranks go first; the same rank in the order asked. */
  take(rank: number): Promise<void> {
    if (this.taken < this.size && this.drained === undefined) {
      this.taken += 1;
      return Promise.resolve();
    }
    return new Promise((start) => {
      const at = this.waiting.findIndex((waiter) => waiter.rank > rank);
      this.waiting.splice(at === -1 ? this.waiting.length : at, 0, { rank, start });
    });
  }

  give(): void {
    const next = this.drained === undefined && this.taken <= this.most ? this.waiting.shift() : undefined;
    if (next !== undefined) return next.start();
    this.taken -= 1;
    if (this.taken === 0) this.drained?.();
  }

  /** Gives no place any more; resolves when every one that is taken has come back. */
  drain(): Promise<void> {
    return new Promise((resolve) => {
      this.drained = resolve;
      if (this.taken === 0) resolve();
    });
  }

  /** Lets everyone who still waits go: for a run that was cancelled, where each of them finds that out and leaves. */
  open(): void {
    this.drained = undefined;
    for (const { start } of this.waiting.splice(0)) {
      this.taken += 1;
      start();
    }
  }
}

/**
 * Who goes first: what ends work already paid for. A merge frees finished
 * items, a census keeps everyone else busy, and of an item's steps the later go first.
 */
const ORDER = ["Bootstrap", "Verifier", "Deliver", "Census", "Decide", "Verify", "Optimize", "Simplify", "Review", "Port", "Retro", "Ledger", "Implement", "Research"];

export const rankOf = (phase: string): number => {
  const at = ORDER.indexOf(phase);
  return at === -1 ? ORDER.length : at;
};
