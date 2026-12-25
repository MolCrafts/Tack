/**
 * The run's places: as many agents work at once as it was given, and a free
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

  constructor(readonly size: number) {}

  get free(): number {
    return this.size - this.taken;
  }

  /** Resolves once a place is taken. Lower ranks go first; the same rank in the order asked. */
  take(rank: number): Promise<void> {
    if (this.taken < this.size) {
      this.taken += 1;
      return Promise.resolve();
    }
    return new Promise((start) => {
      const at = this.waiting.findIndex((waiter) => waiter.rank > rank);
      this.waiting.splice(at === -1 ? this.waiting.length : at, 0, { rank, start });
    });
  }

  give(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.taken -= 1;
    else next.start();
  }
}

/**
 * Who goes first: what ends work already paid for. A merge frees finished
 * items, a census keeps everyone else busy, and of an item's steps the later go first.
 */
const ORDER = ["Bootstrap", "Verifier", "Deliver", "Census", "Simplify", "Optimize", "Review", "Verify", "Port", "Retro", "Ledger", "Cleanup", "Implement", "Research"];

export const rankOf = (phase: string): number => {
  const at = ORDER.indexOf(phase);
  return at === -1 ? ORDER.length : at;
};
