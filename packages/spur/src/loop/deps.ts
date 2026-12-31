/** What builds on what among the items of a run, as the census and the workers find it out. An item starts when all it builds on is merged. */
import { OWNER } from "./types.js";

export class DepGraph {
  /** By slug: what it builds on directly. */
  private readonly on = new Map<string, Set<string>>();

  constructor(initial: Record<string, readonly string[]> = {}) {
    for (const [slug, prereqs] of Object.entries(initial)) this.add(slug, prereqs);
  }

  /** What of these was new, and what was refused because it waits for `slug` itself. */
  add(slug: string, prereqs: readonly string[]): { added: string[]; cycles: string[] } {
    const mine = this.on.get(slug) ?? new Set<string>();
    this.on.set(slug, mine);
    const above = this.allDependents(slug);
    const fresh = prereqs.filter((one) => one && one !== slug && one !== OWNER && !mine.has(one));
    const cycles = fresh.filter((one) => above.includes(one));
    const added = fresh.filter((one) => !above.includes(one));
    for (const one of added) mine.add(one);
    return { added, cycles };
  }

  /** `slug` no longer waits for these. */
  drop(slug: string, prereqs: readonly string[]): void {
    for (const one of prereqs) this.on.get(slug)?.delete(one);
  }

  prereqs(slug: string): string[] {
    return [...(this.on.get(slug) ?? [])];
  }

  dependents(slug: string): string[] {
    return [...this.on].filter(([, on]) => on.has(slug)).map(([one]) => one);
  }

  /** Those that build on it directly or through others, the nearest first. */
  allDependents(slug: string): string[] {
    const all = new Set(this.dependents(slug));
    // A set hands out what is added while it is walked.
    for (const one of all) for (const next of this.dependents(one)) all.add(next);
    return [...all];
  }

  unresolved(slug: string, done: ReadonlySet<string>): string[] {
    return this.prereqs(slug).filter((one) => !done.has(one));
  }

  /** How many unfinished items build on it: the more, the earlier it goes. */
  priority(slug: string, done: ReadonlySet<string>): number {
    return this.allDependents(slug).filter((one) => !done.has(one)).length;
  }

  snapshot(): Record<string, string[]> {
    return Object.fromEntries([...this.on].filter(([, on]) => on.size > 0).map(([slug, on]) => [slug, [...on]]));
  }
}
