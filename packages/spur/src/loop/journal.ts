/**
 * What a run has done, written as it happens, so that a run cut off by a
 * restart, a cancel or a crash is carried on instead of begun again.
 *
 * One JSON object per line, appended. Two things are kept: the answer of
 * every finished step, under a key that names the item, the attempt and the
 * step; and what became of every item. Carrying on needs no saved program
 * state: the items without an outcome go through their steps again, and each
 * step that has an answer returns it at once, so the item is back where it was.
 * A step done anew makes the answers after it stale: they judged other code.
 */
import { appendFileSync, closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentProfile } from "@tack/devkit";
import type { Change } from "./chief-change.js";
import type { Worker } from "../core/engine.js";
import type { Ended } from "./finish.js";
import type { ResourceObservation } from "./pareto.js";
import type { Tuned } from "./tuning.js";
import { decided, type Done, type Item, OWNER, type Report, type Retry, type Ruling, type Settled, type StopPolicy } from "./types.js";

/** The rounds that serve the whole run. */
export type Office = "census" | "merge" | "close" | "chief";

export type Entry =
  | { e: "chief_change"; change: Change }
  | { e: "run"; run: string; from?: string; args?: unknown; appVersion?: string; cwd?: string; provider?: string; sessionId?: string }
  | { e: "stop_policy"; policy: StopPolicy }
  | { e: "resumed_as"; run: string }
  | { e: "begin"; key: string }
  /** An agent took the step begun last under this key. */
  | { e: "agent"; key: string; worker: Worker }
  /** An agent ended, with or without an answer: what it cost (../profile.ts reads it). `waitMs`: until it had a place; `prompt`: characters it was told. */
  | { e: "spent"; key: string; label: string; phase: string; item?: string; answered: boolean; ms: number; waitMs: number; prompt: number; profile?: AgentProfile }
  /** The host took no further agent just then: the step did not start after all. */
  | { e: "refused"; key: string }
  | { e: "answer"; key: string; value: unknown }
  /** The chief looked at everything settled up to here; what it left in force; its reports cover the first `covered`. */
  | { e: "chief"; upto: number; covered: number; shares: Record<string, number>; first: string[]; holdNew: boolean; words: { area: string; text: string }[]; /** What no report has told yet. */ decided?: string[]; report?: Report }
  /** What the chief set for the agents, all of it, each time that changes. */
  | ({ e: "tuned" } & Tuned)
  /** A part of an area has a lead of its own from here on. */
  | ({ e: "area" } & NewArea)
  /** Verified: it waits for its merge. `targetHead`: where the target branch was, for a merge by an agent. */
  | { e: "verified"; slug: string; fp: string; done: Done; settledTimes?: number; unchecked?: boolean; targetHead?: string }
  /** The complete suites ran on this commit; when all passed, nothing is broken any more. `onlyKnown`: every failure was one of a `broken`. */
  | { e: "suite"; commit: string; ok: boolean; reds: number; onlyKnown?: boolean; minutes?: number }
  | { e: "queued"; item: Item; round: number }
  | { e: "census"; round: number; gaps: number }
  | { e: "round"; office: Office; round: number }
  /** Another run has this item: it is not this one's any more. */
  | { e: "left"; slug: string }
  /** What this item waited for was decided; `without`: prerequisites it goes on without. */
  | { e: "decided"; slug: string; text: string; without?: string[] }
  /** It was set aside before it had a branch. */
  | { e: "parked"; slug: string; on: string[]; why: string }
  /** All that is known to come before it. */
  | { e: "deps"; slug: string; after: string[] }
  /** What a job used (./pareto.ts). */
  | { e: "resource"; sample: ResourceObservation }
  /** A merge met conflicts in these files. */
  | { e: "clash"; files: string[] }
  /** A merge broke these tests on the target branch and could not be taken out of it. */
  | { e: "broken"; slug: string; tests: string[]; why: string }
  /** How many agents work at once from here on. */
  | { e: "places"; size: number }
  /** These failures of the quick check stopped this item at its merge. */
  | { e: "tripped"; slug: string; over: string[] }
  /** What the last stage still has to remove, all of it, each time that changes. */
  | { e: "owed"; items: Ended[] }
  /** An attempt at an item ended. With `retry` the item goes on; with `on`, not before those are merged. */
  | { e: "settled"; settled: Settled; retry?: Retry; on?: string[] }
  /** The first `upto` settled attempts are in the ledger; what the retrospective left for later rounds. */
  | { e: "closed"; upto: number; sightings: Record<string, number>; proposed: string[]; regressions: string[] };

export type Written = Entry & { at: string };

type Of<E extends Entry["e"]> = Omit<Extract<Entry, { e: E }>, "e">;

/** What an earlier part of the run left: read once, when it is carried on. */
export interface Past {
  /** Items taken and not finished, those whose steps came furthest first. `written`: an agent has reported code for it. */
  open: { item: Item; round: number; retry?: Retry; on?: string[]; why?: string; steps: number; written?: boolean }[];
  settled: Settled[];
  /** Every item the run ever took. */
  taken: Record<string, { item: Item; round: number }>;
  chief?: Of<"chief">;
  /** Areas the chief set up. */
  areas: NewArea[];
  tuned?: Tuned;
  /** How many of `settled` the ledger already has. */
  closed: number;
  rounds: Record<Office, number>;
  gaps: number;
  sightings: Record<string, number>;
  proposed: string[];
  regressions: string[];
  /** Conflicts per file. */
  clashes: Record<string, number>;
  /** The items each failure of the quick check stopped at their merge. */
  tripped: Record<string, string[]>;
  /** The tests that fail on the target branch until these items are repaired. */
  broken: Record<string, { tests: string[]; why: string }>;
  verified: Record<string, Omit<Of<"verified">, "slug">>;
  /** What comes before each item. */
  deps: Record<string, string[]>;
  resources: ResourceObservation[];
  lastSuite?: Of<"suite">;
  /** How long the complete suites took when they passed first. */
  suiteMinutes?: number;
  /** How many agents worked at once at the end. */
  places?: number;
  /** Ended items that left something to remove. */
  owed: Ended[];
  /** Agent calls made. */
  calls: number;
  /** Another version of spur wrote the last part. */
  versionUpgrade?: { from: string; to: string };
}

export interface NewArea {
  id: string;
  name: string;
  from: string;
  slugs: string[];
}

/** The key of one step of one attempt at an item. */
export const stepKey = (slug: string, retry: Retry | undefined, label: string): string => `${slug}/${retry?.attempt ?? 0}${retry?.waited ? `w${retry.waited}` : ""}/${label}`;

export function parse(text: string): Written[] {
  return text.split("\n").flatMap((line) => {
    if (line === "") return [];
    try {
      return [JSON.parse(line) as Written];
    } catch {
      // The process died while writing this line: that step has no answer yet.
      return [];
    }
  });
}

/** An answer and its place in the journal: a later one was given later. */
export interface Kept {
  value: unknown;
  at: number;
}

/** What a journal says of the part of the run that writes it. */
type Origin = Omit<Of<"run">, "run">;

export class Journal {
  /** The last answer, the last begin and the last agent of each step, with their place in the journal; the newest agent at the end. */
  private readonly answers = new Map<string, Kept>();
  private readonly started = new Map<string, number>();
  private readonly workers = new Map<string, { worker: Worker; at: number }>();
  /** Where this part of the run begins. */
  private readonly from: number;

  private constructor(
    private readonly entries: Written[],
    private file: number | undefined,
    readonly path: string | undefined,
    private readonly versionUpgrade: Past["versionUpgrade"],
  ) {
    entries.forEach((entry, at) => this.index(entry, at));
    this.from = entries.length;
    // Another version may not go on in the conversations of this one.
    if (versionUpgrade !== undefined) this.workers.clear();
  }

  /** A journal of its own for `run`; with `from`, one that starts with everything that run wrote. Without `dir` it is kept in memory only. */
  static open(run: string, { dir, ...origin }: Origin & { dir?: string } = {}): Journal {
    const { from, appVersion } = origin;
    if (from !== undefined && dir === undefined) throw new Error("spur keeps no journals here (persist is off): there is nothing to carry on");
    const past = from === undefined ? [] : readJournal(dir!, from);
    const before = past.findLast((entry) => entry.e === "run")?.appVersion;
    const path = dir && journalPath(dir, run);
    let file: number | undefined;
    if (path) {
      mkdirSync(dirname(path), { recursive: true });
      prune(dirname(path));
      file = openSync(path, "ax", 0o600);
      appendFileSync(file, past.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    }
    const journal = new Journal(past, file, path, before && appVersion && before !== appVersion ? { from: before, to: appVersion } : undefined);
    journal.write({ e: "run", run, ...origin });
    return journal;
  }

  write(entry: Entry): void {
    const written: Written = { at: new Date().toISOString(), ...entry };
    this.index(entry, this.entries.push(written) - 1);
    if (this.file === undefined) return;
    appendFileSync(this.file, `${JSON.stringify(written)}\n`);
    if (entry.e === "chief_change") fsyncSync(this.file);
  }

  /** A hard link keeps exactly one journal per pending branch through both
   * prune and tidy. A new run takes it over only after syncing its first event. */
  pin(path: string): void {
    const next = path + ".next";
    rmSync(next, { force: true });
    linkSync(this.path!, next);
    renameSync(next, path);
    const dir = openSync(dirname(path), "r");
    fsyncSync(dir);
    closeSync(dir);
  }

  /** All there is, that of the runs this one carries on included. */
  written(): readonly Written[] {
    return this.entries;
  }

  answer(key: string): Kept | undefined {
    return this.answers.get(key);
  }

  /** How many steps with such a key were begun. */
  count(prefix: string): number {
    return [...this.started.keys()].filter((key) => key.startsWith(prefix)).length;
  }

  /** The agent that took a step last. */
  worker(key: string): Worker | undefined {
    return this.workers.get(key)?.worker;
  }

  /** The agent that took a step with such a key last. */
  lastWorker(prefix: string): Worker | undefined {
    return [...this.workers].findLast(([key]) => key.startsWith(prefix))?.[1].worker;
  }

  /** What the leads ruled, oldest first. */
  rulings(): { key: string; slug: string; ruling: Ruling }[] {
    return [...this.answers]
      .filter(([, { value }]) => typeof (value as Ruling | null)?.decision === "string")
      .sort(([, a], [, b]) => a.at - b.at)
      .map(([key, { value }]) => ({ key, slug: key.split("/")[0]!, ruling: value as Ruling }));
  }

  /** An agent started on this step and gave no answer: what it did may still be lying around. */
  cutOff(key: string): boolean {
    return (this.started.get(key) ?? -1) > (this.answers.get(key)?.at ?? -1);
  }

  /** The agent the end of the last part of the run cut off on this step; only once, so that a conversation that is broken is not opened again and again. */
  cutOffWorker(key: string): Worker | undefined {
    const last = this.workers.get(key);
    return last !== undefined && last.at < this.from && last.at > this.started.get(key)! && this.cutOff(key) ? last.worker : undefined;
  }

  /** An agent was asked for this step, whether it answered or not. */
  begun(key: string): boolean {
    return this.started.has(key) || this.answers.has(key);
  }

  close(): void {
    if (this.file !== undefined) closeSync(this.file);
    this.file = undefined;
  }

  past(): Past {
    const past: Past = { open: [], settled: [], taken: {}, closed: 0, areas: [], rounds: { census: 0, merge: 0, close: 0, chief: 0 }, gaps: -1, sightings: {}, proposed: [], regressions: [], clashes: {}, tripped: {}, broken: {}, verified: {}, deps: {}, resources: [], owed: [], calls: 0, versionUpgrade: this.versionUpgrade };
    /** Every item, and those that are not finished. */
    const items: Record<string, Past["open"][number]> = {};
    const open = new Set<string>();
    for (const entry of this.entries) {
      if (entry.e === "queued") {
        const { slug } = entry.item;
        items[slug] = { item: entry.item, round: entry.round, steps: 0 };
        open.add(slug);
        delete past.verified[slug];
      } else if (entry.e === "verified") past.verified[entry.slug] = entry;
      else if (entry.e === "suite") {
        past.lastSuite = entry;
        if (entry.ok) [past.suiteMinutes, past.broken] = [past.suiteMinutes ?? entry.minutes, {}];
      } else if (entry.e === "begin") past.calls += 1;
      else if (entry.e === "refused") past.calls -= 1;
      else if (entry.e === "census") [past.rounds.census, past.gaps] = [entry.round, entry.gaps];
      else if (entry.e === "chief") past.chief = entry;
      else if (entry.e === "area") {
        const { id, name, from, slugs } = entry;
        past.areas.push({ id, name, from, slugs });
        for (const slug of slugs) if (items[slug] !== undefined) items[slug].item = { ...items[slug].item, area: id };
      } else if (entry.e === "tuned") past.tuned = entry;
      else if (entry.e === "round") past.rounds[entry.office] = entry.round;
      else if (entry.e === "settled") {
        const { settled, retry, on } = entry;
        const { slug } = settled;
        past.settled.push(settled);
        delete past.verified[slug];
        if (settled.outcome === "merged") for (const one of [slug, ...(settled.note.closes ?? [])]) delete past.broken[one];
        // A merged item that was taken out of the target branch again is open once more.
        if (retry !== undefined) Object.assign(items[slug]!, { retry, on, why: undefined });
        if (retry !== undefined) open.add(slug);
        else open.delete(slug);
      } else if (entry.e === "left") {
        open.delete(entry.slug);
        delete past.verified[entry.slug];
      } else if (entry.e === "parked") Object.assign(items[entry.slug]!, { on: entry.on, why: entry.why });
      else if (entry.e === "decided") {
        const { slug, text, without = [] } = entry;
        const wanted = (one: string) => !without.includes(one);
        const one = items[slug]!;
        if (one.retry !== undefined) one.retry = decided(one.retry, text);
        one.item = { ...one.item, after: one.item.after?.filter(wanted), ...(one.retry === undefined && { decision: text }) };
        one.on = one.on?.filter((other) => other !== OWNER && wanted(other));
        one.why = undefined;
        past.deps[slug] = past.deps[slug]?.filter(wanted) ?? [];
      } else if (entry.e === "deps") {
        past.deps[entry.slug] = entry.after;
        items[entry.slug]!.item = { ...items[entry.slug]!.item, after: entry.after };
      } else if (entry.e === "resource") past.resources.push(entry.sample);
      else if (entry.e === "clash") for (const file of entry.files) past.clashes[file] = (past.clashes[file] ?? 0) + 1;
      else if (entry.e === "broken") past.broken[entry.slug] = { tests: entry.tests, why: entry.why };
      else if (entry.e === "owed") past.owed = entry.items;
      else if (entry.e === "places") past.places = entry.size;
      else if (entry.e === "tripped") for (const one of entry.over) past.tripped[one] = [...(past.tripped[one] ?? []), entry.slug];
      else if (entry.e === "closed") ({ upto: past.closed, sightings: past.sightings, proposed: past.proposed, regressions: past.regressions } = entry);
    }
    past.taken = items;
    past.open = [...open].map((slug) => {
      const prefix = stepKey(slug, items[slug]!.retry, "");
      const steps = [...this.answers.keys()].filter((key) => key.startsWith(prefix));
      return { ...items[slug]!, steps: steps.length, written: steps.some((key) => key.startsWith(`${prefix}impl-`)) };
    }).sort((a, b) => b.steps - a.steps);
    return past;
  }

  private index(entry: Entry, at: number): void {
    if (entry.e === "answer") this.answers.set(entry.key, { value: entry.value, at });
    else if (entry.e === "begin") this.started.set(entry.key, at);
    else if (entry.e === "agent") {
      this.workers.delete(entry.key);
      this.workers.set(entry.key, { worker: entry.worker, at });
    }
  }
}

export function journalPath(dir: string, run: string): string {
  if (!/^[\w-]+$/.test(run)) throw new Error(`not a run id: ${run}`);
  return join(dir, `${run}.jsonl`);
}

export const hasJournal = (dir: string, run: string): boolean => (statSync(journalPath(dir, run), { throwIfNoEntry: false })?.size ?? 0) > 0;

/** All that a run wrote, that of the runs it carries on included. */
export const readJournal = (dir: string, run: string): Written[] => parse(readFileSync(journalPath(dir, run), "utf8"));

/** The run that carried this one on last, or itself. */
export function latest(dir: string, run: string): string {
  const next = hasJournal(dir, run) ? readJournalMeta(dir, run).resumedAs : undefined;
  return next !== undefined && hasJournal(dir, next) ? latest(dir, next) : run;
}

export type JournalMeta = ReturnType<typeof readJournalMeta>;

/** What a journal says of its run, for one that the board has forgotten. */
export function readJournalMeta(dir: string, run: string) {
  const entries = readJournal(dir, run);
  // Before it stands what the runs it carries on wrote.
  const own = entries.slice(entries.findLastIndex(({ e }) => e === "run"));
  return {
    ...own.find((entry) => entry.e === "run"),
    startedAt: entries[0]?.at,
    stopPolicy: own.findLast((entry) => entry.e === "stop_policy")?.policy,
    waves: entries.findLast((entry) => entry.e === "census")?.round,
    resumedAs: own.findLast((entry) => entry.e === "resumed_as")?.run,
  };
}

/** Says in the journal of `from` that `to` took over, so that nobody carries it on twice, also where the board has forgotten it. */
export const markJournalResumed = (dir: string, from: string, to: string): void =>
  // Its last line may be half written.
  appendFileSync(journalPath(dir, from), `\n${JSON.stringify({ at: new Date().toISOString(), e: "resumed_as", run: to })}\n`);

/** How many times in a row the run was carried on, or begun, without one step being finished. */
export function fruitless(dir: string, run: string): number {
  const entries = readJournal(dir, run);
  return entries.slice(entries.findLastIndex(({ e }) => e === "answer") + 1).filter(({ e }) => e === "run").length;
}

/** Journals kept, the newest. */
const KEEP = 50;

function prune(dir: string): void {
  const all = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { path } of all.slice(KEEP)) rmSync(path, { force: true });
}
