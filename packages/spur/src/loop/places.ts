/**
 * The run's places: at most as many agents work at once as it was given, and a free
 * place goes to the waiting call that matters most, not the one that asked
 * first. So the merge queue and the census need no places kept empty for them:
 * they take the next one that frees.
 */
export class Places {
  private taken = 0;
  private held = false;
  private readonly waiting: { rank: number; start(): void }[] = [];
  private emptied = (): void => undefined;

  constructor(private most: number) {}

  /** How many may be taken now. */
  get size(): number {
    return this.most;
  }

  get free(): number {
    return Math.max(this.most - this.taken, 0);
  }

  /** More places start whoever waits; fewer let the steps under way finish. */
  resize(size: number): void {
    this.most = size;
    this.fill();
  }

  /** Resolves once a place is taken. Lower ranks go first; the same rank in the order asked. */
  take(rank: number): Promise<void> {
    return new Promise((start) => {
      const at = this.waiting.findIndex((waiter) => waiter.rank > rank);
      this.waiting.splice(at === -1 ? this.waiting.length : at, 0, { rank, start });
      this.fill();
    });
  }

  give(): void {
    this.taken -= 1;
    if (this.taken === 0) this.emptied();
    this.fill();
  }

  /** Nobody gets a place until `open`: the run is paused, or ends after its steps. */
  hold(): void {
    this.held = true;
  }

  open(): void {
    this.held = false;
    this.fill();
  }

  /** Resolves when every place that is taken has come back. */
  empty(): Promise<void> {
    return this.taken === 0 ? Promise.resolve() : new Promise((resolve) => (this.emptied = resolve));
  }

  private fill(): void {
    while (!this.held && this.taken < this.most && this.waiting.length > 0) {
      this.taken += 1;
      this.waiting.shift()!.start();
    }
  }
}

/**
 * Who goes first: what ends work already paid for. A merge frees finished
 * items, a census keeps everyone else busy, and of an item's steps the later go first.
 */
const ORDER = ["Deliver", "Lead", "Chief", "Census", "Review", "Implement"];

export const rankOf = (phase: string): number => ORDER.indexOf(phase);
