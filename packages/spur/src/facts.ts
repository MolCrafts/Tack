import type { PauseMode, StopPolicy } from "./loop/types.js";

/** What the loop says about itself, as data: the run's set-up and what became
 * of every item. The loop tells one fact at a time, the board folds them into
 * the run's `facts`, and progress, stats and report read only those and the
 * agent calls. Log lines are for people; nothing is read back out of them.
 */
export interface Speed {
  backend: string;
  /** How many times faster than `than` (below 1: slower). */
  ratio: number;
  than: "oracle" | "cpu";
}

/** `again`: it goes on from its kept branch. `parked`: it waits for another item or a decision. `later`: this run does not begin it. */
export type ItemState = "queued" | "writing" | "green" | "merged" | "handed_over" | "blocked" | "again" | "parked" | "later";

/** Why an item is worked on again: it was too slow, or a step failed. */
export type Redo = "slow" | "failed";

export interface ItemFact {
  slug: string;
  area?: string;
  backends: string[];
  /** The census round that found it. */
  round: number;
  /** It goes on from a branch of an earlier run. */
  continued?: boolean;
  state: ItemState;
  /** When it came into this state. */
  since: string;
  /** Which attempt this is, from 1. */
  attempt: number;
  /** Set from its second attempt on: what ended the last one. */
  redo?: Redo;
  /** Why it is in this state. */
  note?: string;
  /** An agent that had no part in it decides how it goes on, and `note` says what there is to decide. */
  asks?: boolean;
  /** What was decided last. */
  decision?: string;
  /** Prerequisite item slugs in the dynamic dependency graph. */
  after?: string[];
  speeds: Speed[];
  /** The speedup over the oracle each backend needed. */
  needs: Record<string, number>;
  /** Set when this run merged it, not an earlier part of it. */
  mergedAt?: string;
}

/** Time an item stood still: until another one was done with a file, or from green to merged. */
export interface Wait {
  kind: "file" | "merge";
  slug: string;
  path?: string;
  from: string;
  to?: string;
}

/** What a lead ruled on a matter of an item; `asked`: the question of the worker it answers. */
export interface RulingFact {
  at: string;
  area: string;
  slug: string;
  kind: "claim" | "question" | "stuck" | "merge";
  decision: string;
  text: string;
  asked?: string;
}

export interface RunFacts {
  backends: { name: string; where: string }[];
  areas: { id: string; name: string }[];
  /** Absent: no limit. */
  maxRounds?: number;
  /** The last census round. */
  round: number;
  items: Record<string, ItemFact>;
  waits: Wait[];
  /** The last complete test of the target branch. */
  suite?: { commit: string; ok: boolean; at: string; minutes?: number };
  /** Commits on the target branch that the run did not make. */
  outside?: { commit: string; author: string; subject: string }[];
  /** How many agents may work at once, each time that changed: fewer than the run was given while the model service cannot serve more. */
  places?: { at: string; size: number }[];
  /** Jobs of the run's clusters, looked at every few minutes: with a machine, and waiting for one. */
  jobs?: { at: string; running: number; queued: number }[];
  /** The last rulings of the leads, the newest last. */
  rulings?: RulingFact[];
  /** What the chief of staff reported, the newest last. */
  reports?: { at: string; text: string }[];
  /** When a further attempt at an item began. */
  retries: string[];
  /** Live dynamic dependency graph (`slug -> prerequisite slugs`), present once dependencies exist. */
  deps?: Record<string, string[]>;
  /** Live control state for pause/unpause and stop policies. */
  paused?: boolean;
  pauseMode?: PauseMode;
  stopPolicy?: StopPolicy;
}

export type Fact =
  | { fact: "setup"; backends: RunFacts["backends"]; areas: RunFacts["areas"]; maxRounds?: number }
  | { fact: "census"; round: number }
  /** The chief gave a part of an area a lead of its own. */
  | { fact: "areas"; areas: RunFacts["areas"] }
  /** The chief of staff reports. */
  | { fact: "report"; text: string }
  /** A lead ruled. */
  | ({ fact: "ruling" } & Omit<RulingFact, "at">)
  /** What changed about an item. `earlier`: it happened before the run was carried on. */
  | ({ fact: "item"; slug: string; earlier?: boolean } & Partial<Omit<ItemFact, "slug" | "since" | "mergedAt">>)
  /** It could be written, but another item is changing `path`. */
  | { fact: "waiting"; slug: string; path: string }
  /** The complete suites ran on this commit of the target branch. */
  | { fact: "suite"; commit: string; ok: boolean; minutes?: number }
  /** Others committed to the target branch. */
  | { fact: "outside"; commits: NonNullable<RunFacts["outside"]> }
  /** So many agents may work at once from now on. */
  | { fact: "places"; size: number }
  | { fact: "jobs"; running: number; queued: number }
  /** Its next step waits for a free place. */
  | { fact: "next"; slug: string; phase: string }
  /** Live run control state changed (paused / resumed / stop policy). */
  | { fact: "control"; paused?: boolean; pauseMode?: PauseMode; stopPolicy?: StopPolicy };

/** The states in which no step of the item is going on. */
export const RESTS: ReadonlySet<ItemState> = new Set(["green", "merged", "handed_over", "blocked", "again", "parked"]);

/** Samples of the jobs a run keeps: two days of them at least. */
const JOB_SAMPLES = 1000;
/** Reports of the chief a run keeps: two days of them at least. */
const REPORTS = 30;
/** Rulings a run shows, and how much of each: all of them, in full, are in its journal. */
const RULINGS = 100;
const RULING_CHARS = 600;

export const noFacts = (): RunFacts => ({ backends: [], areas: [], round: 0, items: {}, waits: [], retries: [] });

export function apply(facts: RunFacts, said: Fact, at: string): void {
  switch (said.fact) {
    case "setup": {
      const { fact: _, ...setup } = said;
      Object.assign(facts, setup);
      return;
    }
    case "census":
      facts.round = said.round;
      return;
    case "areas":
      facts.areas = said.areas;
      return;
    case "report":
      facts.reports = [...(facts.reports ?? []), { at, text: said.text }].slice(-REPORTS);
      return;
    case "ruling": {
      const { fact: _, ...ruling } = said;
      const short = (text: string) => (text.length > RULING_CHARS ? `${text.slice(0, RULING_CHARS)}…` : text);
      facts.rulings = [...(facts.rulings ?? []), { ...ruling, at, text: short(ruling.text), ...(ruling.asked !== undefined && { asked: short(ruling.asked) }) }].slice(-RULINGS);
      return;
    }
    case "control":
      if (said.paused !== undefined) facts.paused = said.paused;
      if (said.pauseMode !== undefined) facts.pauseMode = said.pauseMode;
      else if (said.paused === false) delete facts.pauseMode;
      if (said.stopPolicy !== undefined) facts.stopPolicy = said.stopPolicy;
      return;
    case "suite":
      facts.suite = { commit: said.commit, ok: said.ok, at, ...(said.minutes !== undefined && { minutes: said.minutes }) };
      return;
    case "outside":
      facts.outside = [...(facts.outside ?? []), ...said.commits];
      return;
    case "places":
      facts.places = [...(facts.places ?? []), { at, size: said.size }];
      return;
    case "jobs": {
      const last = facts.jobs?.at(-1);
      if (last?.running !== said.running || last.queued !== said.queued) facts.jobs = [...(facts.jobs ?? []), { at, running: said.running, queued: said.queued }].slice(-JOB_SAMPLES);
      return;
    }
    case "waiting":
      facts.waits.push({ kind: "file", slug: said.slug, path: said.path, from: at });
      return;
    case "item": {
      const { fact: _, slug, earlier = false, ...change } = said;
      const old = facts.items[slug] ?? { slug, backends: [], round: 0, state: "queued", since: at, attempt: 1, speeds: [], needs: {} };
      const item: ItemFact = { ...old, ...change, ...(change.state !== undefined && { since: at }) };
      // Taken out of the target branch again: it is not merged any more.
      if (change.state !== undefined && change.state !== "merged") delete item.mergedAt;
      // Moving off `parked` without explicitly asking again clears any prior question flag.
      if (change.state !== undefined && change.state !== "parked" && change.asks === undefined) delete item.asks;
      facts.items[slug] = item;
      if (change.after !== undefined) {
        if (change.after.length > 0) (facts.deps ??= {})[slug] = [...change.after];
        else if (facts.deps !== undefined) delete facts.deps[slug];
      }
      if (change.state === "writing") {
        const wait = facts.waits.findLast((one) => one.kind === "file" && one.slug === slug && one.to === undefined);
        if (wait !== undefined) wait.to = at;
        if (item.attempt > 1 && old.state !== "writing") facts.retries.push(at);
      }
      if (change.state === "merged" && !earlier) {
        item.mergedAt = at;
        if (old.state === "green") facts.waits.push({ kind: "merge", slug, from: old.since, to: at });
      }
    }
  }
}
