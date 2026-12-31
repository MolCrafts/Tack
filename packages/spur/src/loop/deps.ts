/**
 * Dynamic directed acyclic dependency graph between Spur work items.
 * Edge `slug -> prereq` means `slug` depends on `prereq` (must wait until `prereq` is merged).
 * Supports incremental discovery (from Census, Research, Implement, Port, Verify, Optimize),
 * cycle rejection, transitive queries, and critical-path priority scoring.
 */
import { OWNER } from "./types.js";

export interface DepEdgeResult {
  /** Newly added prerequisite slugs (not already present and not forming a cycle). */
  added: string[];
  /** Prerequisite slugs rejected because adding them would form a cycle. */
  cycles: string[];
}

export class DepGraph {
  /** Direct prerequisites: slug -> set of prereq slugs. */
  private readonly forward = new Map<string, Set<string>>();
  /** Reverse edges: prereq -> set of dependent slugs waiting on it. */
  private readonly reverse = new Map<string, Set<string>>();

  constructor(initial?: Record<string, readonly string[]>) {
    if (initial !== undefined) {
      for (const [slug, prereqs] of Object.entries(initial)) this.add(slug, prereqs);
    }
  }

  /**
   * Register `slug -> prereq` edges for each valid prerequisite slug.
   * Ignores self-references and `OWNER`; rejects edges that would create a cycle.
   */
  add(slug: string, prereqs: readonly string[]): DepEdgeResult {
    const added: string[] = [];
    const cycles: string[] = [];
    for (const raw of prereqs) {
      const prereq = raw.trim();
      if (!prereq || prereq === slug || prereq === OWNER) continue;
      const existing = this.forward.get(slug);
      if (existing?.has(prereq)) continue;
      if (this.dependsOn(prereq, slug)) {
        cycles.push(prereq);
        continue;
      }
      let fwd = existing;
      if (fwd === undefined) {
        fwd = new Set<string>();
        this.forward.set(slug, fwd);
      }
      fwd.add(prereq);
      let rev = this.reverse.get(prereq);
      if (rev === undefined) {
        rev = new Set<string>();
        this.reverse.set(prereq, rev);
      }
      rev.add(slug);
      added.push(prereq);
    }
    return { added, cycles };
  }

  /** `slug` no longer waits for these. */
  drop(slug: string, prereqs: readonly string[]): void {
    for (const prereq of prereqs) {
      this.forward.get(slug)?.delete(prereq);
      this.reverse.get(prereq)?.delete(slug);
    }
  }

  /** Whether `from` transitively depends on `target`. */
  dependsOn(from: string, target: string): boolean {
    if (from === target) return true;
    const seen = new Set<string>([from]);
    const queue = [from];
    for (let i = 0; i < queue.length; i += 1) {
      const next = this.forward.get(queue[i]!);
      if (next === undefined) continue;
      for (const dep of next) {
        if (dep === target) return true;
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    return false;
  }

  /** Direct prerequisite slugs of `slug`. */
  prereqs(slug: string): string[] {
    return [...(this.forward.get(slug) ?? [])];
  }

  /** All transitive prerequisite slugs of `slug` (BFS order). */
  allPrereqs(slug: string): string[] {
    const seen = new Set<string>();
    const queue = [...(this.forward.get(slug) ?? [])];
    for (const dep of queue) seen.add(dep);
    for (let i = 0; i < queue.length; i += 1) {
      const next = this.forward.get(queue[i]!);
      if (next === undefined) continue;
      for (const dep of next) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    return queue;
  }

  /** Direct downstream items depending on `slug`. */
  dependents(slug: string): string[] {
    return [...(this.reverse.get(slug) ?? [])];
  }

  /** All transitive downstream items depending on `slug`. */
  allDependents(slug: string): string[] {
    const seen = new Set<string>();
    const queue = [...(this.reverse.get(slug) ?? [])];
    for (const dep of queue) seen.add(dep);
    for (let i = 0; i < queue.length; i += 1) {
      const next = this.reverse.get(queue[i]!);
      if (next === undefined) continue;
      for (const dep of next) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    return queue;
  }

  /** Direct prerequisites of `slug` not yet present in `done`. */
  unresolved(slug: string, done: ReadonlySet<string>): string[] {
    return this.prereqs(slug).filter((dep) => !done.has(dep));
  }

  /** How many unfinished downstream items transitively depend on `slug` (higher = higher scheduling priority). */
  priority(slug: string, done: ReadonlySet<string>): number {
    if (done.has(slug)) return 0;
    return this.allDependents(slug).filter((dep) => !done.has(dep)).length;
  }

  /** Plain serializable snapshot of all non-empty dependency lists. */
  snapshot(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [slug, deps] of this.forward) {
      if (deps.size > 0) out[slug] = [...deps];
    }
    return out;
  }
}
