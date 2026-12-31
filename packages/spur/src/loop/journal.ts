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
import { appendFileSync, closeSync, fsyncSync, linkSync, renameSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentProfile } from "@tack/devkit";
import type { Change } from "./chief-change.js";
import type { Worker } from "../core/engine.js";
import type { Ended } from "./finish.js";
import type { Handed, Handover } from "./handover.js";
import type { ResourceObservation } from "./pareto.js";
import type { Tuned } from "./tuning.js";
import { decided, type Done, type Item, OWNER, type Report, type Retry, type Ruling, type Settled, type StopPolicy } from "./types.js";

export const JOURNAL_VERSION = 1;

/** The rounds that serve the whole run. */
export type Office = "census" | "merge" | "close" | "chief";

export type Entry =
  | { e: "chief_change"; change: Change }
  | { e: "run"; v: number; run: string; from?: string; args?: unknown; appVersion?: string; cwd?: string; provider?: string; sessionId?: string }
  | { e: "stop_policy"; policy: StopPolicy }
  | { e: "resumed_as"; run: string }
  | { e: "begin"; key: string }
  /** An agent took the step begun last under this key. */
  | { e: "agent"; key: string; worker: Worker }
  /** An agent ended, with or without an answer: what it cost (../profile.ts reads it). `waitMs`: until it had a place; `prompt`: characters it was told. */
  | { e: "spent"; key: string; label: string; phase: string; item?: string; answered: boolean; ms: number; waitMs: number; prompt: number; profile?: AgentProfile }
  /** Git HEAD of the worktree right before an idempotent step began (for clean retry on crash). */
  | { e: "step_base"; key: string; head: string }
  /** The host took no further agent just then: the step did not start after all. */
  | { e: "refused"; key: string }
  | { e: "answer"; key: string; value: unknown }
  /** The chief looked at everything settled up to here; what it left in force; its reports cover the first `covered`. */
  | { e: "chief"; upto: number; covered: number; shares: Record<string, number>; first: string[]; holdNew: boolean; words: { area: string; text: string }[]; /** What no report has told yet. */ decided?: string[]; report?: Report }
  /** What the chief set for the agents, all of it, each time that changes. */
  | ({ e: "tuned" } & Tuned)
  /** A part of an area has a lead of its own from here on. */
  | ({ e: "area" } & NewArea)
  /** Verified green item waiting in the merge queue, restorable directly on restart. */
  | { e: "verified"; slug: string; fp: string; done: Done; settledTimes?: number; unchecked?: boolean; targetHead?: string }
  /** Complete suites finished on this target commit. `onlyKnown` is true when every failure was already accounted for in `knownRed`. */
  | { e: "suite"; commit: string; ok: boolean; reds: number; onlyKnown?: boolean; minutes?: number }
  | { e: "queued"; item: Item; round: number }
  | { e: "census"; round: number; gaps: number }
  | { e: "round"; office: Office; round: number }
  /** Another run has this item: it is not this one's any more. */
  | { e: "left"; slug: string }
  /** What this item waited for was decided; `without`: prerequisites it goes on without. */
  | { e: "decided"; slug: string; text: string; without?: string[] }
  /** Item was parked before any branch/retry existed (e.g. Research waits_for OWNER or cycle). */
  | { e: "parked"; slug: string; on: string[]; why: string }
  /** Dynamic prerequisite edges discovered for `slug`. */
  | { e: "deps"; slug: string; after: string[] }
  /** Parsed job/log resource observation for Spur's Pareto allocator. */
  | { e: "resource"; sample: ResourceObservation }
  /** A merge met conflicts in these files. */
  | { e: "clash"; files: string[] }
  /** A merge broke these tests on the target branch and could not be taken out of it. */
  | { e: "broken"; slug: string; tests: string[]; why: string }
  /** The complete suites passed again. */
  | { e: "mended" }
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

/** What an earlier part of the run left: read once, when it is carried on. */
export interface Past {
  /** Items taken and not finished, those whose steps came furthest first. `written`: an agent has reported code for it. */
  open: { item: Item; round: number; retry?: Retry; on?: string[]; why?: string; steps: number; written?: boolean }[];
  settled: Settled[];
  /** Every item the run ever took. */
  taken: Record<string, { item: Item; round: number }>;
  chief?: Omit<Extract<Entry, { e: "chief" }>, "e">;
  /** Areas the chief set up. */
  areas: NewArea[];
  /** What the chief set for the agents. */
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
  /** Green items already verified and queued for merge before the run stopped. */
  verified: Record<string, { fp: string; done: Done; settledTimes?: number; unchecked?: boolean; targetHead?: string }>;
  /** Dynamic dependency edges (`slug -> prerequisite slugs`) persisted across restarts. */
  deps: Record<string, string[]>;
  /** Historical resource observations persisted across restarts for Pareto allocation. */
  resources: ResourceObservation[];
  /** Most recent complete suite result recorded in the journal. */
  lastSuite?: { commit: string; ok: boolean; reds: number; onlyKnown?: boolean };
  /** How long the complete suites took when they passed first. */
  suiteMinutes?: number;
  /** How many agents worked at once at the end. */
  places?: number;
  /** Ended items that left something to remove. */
  owed: Ended[];
  /** Agent calls made. */
  calls: number;
  /** Present when resuming from a journal written by a different `@tack/spur` version. */
  versionUpgrade?: { from: string; to: string };
}

/** Portable metadata stored in the journal so runs can still resume if `board.json` was cleared across versions. */
export interface JournalMeta {
  args?: unknown;
  appVersion?: string;
  cwd?: string;
  provider?: string;
  sessionId?: string;
  stopPolicy?: StopPolicy;
  waves?: number;
  startedAt?: string;
  resumedAs?: string;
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
  const out: Written[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      out.push(JSON.parse(line) as Written);
    } catch {
      // The process died while writing this line: that step has no answer yet.
    }
  }
  const head = out[0];
  if (head !== undefined && (head.e !== "run" || typeof head.v !== "number" || head.v < JOURNAL_VERSION)) {
    throw new Error(`this spur journal is not of version ${JOURNAL_VERSION}`);
  }
  return out;
}

/** An answer and its place in the journal: a later one was given later. */
export interface Kept {
  value: unknown;
  at: number;
}

export class Journal {
  /** The last answer and the last begin of each step, with their place in the journal. */
  private readonly answers = new Map<string, Kept>();
  private readonly started = new Map<string, number>();
  /** Who worked on each step last, in an earlier part of the run. */
  private readonly before = new Map<string, Worker>();
  /** Who worked on each step last, the newest at the end; not those of another version of Tack. */
  private readonly workers = new Map<string, Worker>();
  /** Recorded pre-step worktree HEAD commit per step key, for clean reset after a hard crash. */
  private readonly bases = new Map<string, string>();

  private constructor(
    private readonly entries: Written[],
    private file: number | undefined,
    readonly path?: string,
    private readonly versionUpgrade?: { from: string; to: string },
  ) {
    entries.forEach((entry, at) => {
      this.index(entry, at);
      if (versionUpgrade === undefined) {
        if (entry.e === "agent") this.before.set(entry.key, entry.worker);
        else if (entry.e === "begin") this.before.delete(entry.key);
      }
    });
    if (versionUpgrade !== undefined) this.workers.clear();
  }

  /** A journal of its own for `run`; with `from`, one that starts with everything that run wrote. Without `dir` it is kept in memory only. */
  static open(run: string, options: { dir?: string; from?: string; args?: unknown; appVersion?: string; cwd?: string; provider?: string; sessionId?: string } = {}): Journal {
    const { dir, from, args, appVersion, cwd, provider, sessionId } = options;
    if (from !== undefined && dir === undefined) throw new Error("spur keeps no journals here (persist is off): there is nothing to carry on");
    const past = from === undefined ? [] : parse(readFileSync(journalPath(dir!, from), "utf8"));
    let prevVersion: string | undefined;
    for (let i = past.length - 1; i >= 0; i--) {
      const entry = past[i];
      if (entry?.e === "run" && entry.appVersion !== undefined) {
        prevVersion = entry.appVersion;
        break;
      }
    }
    const versionUpgrade = appVersion !== undefined && prevVersion !== undefined && prevVersion !== appVersion ? { from: prevVersion, to: appVersion } : undefined;
    let file: number | undefined;
    if (dir !== undefined) {
      const path = journalPath(dir, run);
      mkdirSync(dirname(path), { recursive: true });
      prune(dir);
      file = openSync(path, "ax", 0o600);
      if (past.length > 0) appendFileSync(file, `${past.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    }
    const journal = new Journal(past, file, dir && journalPath(dir, run), versionUpgrade);
    journal.write({
      e: "run",
      v: JOURNAL_VERSION,
      run,
      ...(from !== undefined && { from }),
      ...(args !== undefined && { args }),
      ...(appVersion !== undefined && { appVersion }),
      ...(cwd !== undefined && { cwd }),
      ...(provider !== undefined && { provider }),
      ...(sessionId !== undefined && { sessionId }),
    });
    return journal;
  }

  write(entry: Entry): void {
    const written: Written = { at: new Date().toISOString(), ...entry };
    this.index(entry, this.entries.push(written) - 1);
    if (this.file !== undefined) {
      appendFileSync(this.file, `${JSON.stringify(written)}\n`);
      if (entry.e === "chief_change") fsyncSync(this.file);
    }
  }

  /** A hard link keeps exactly one journal per pending branch through both
   * prune and tidy. A new run takes it over only after syncing its first event. */
  pin(path: string): void {
    if (!this.path || this.file === undefined) throw new Error("chief_change requires a durable journal");
    const next = path + ".next";
    rmSync(next, { force: true });
    linkSync(this.path, next);
    renameSync(next, path);
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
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
    return this.workers.get(key);
  }

  /** The agent that took a step with such a key last. */
  lastWorker(prefix: string): Worker | undefined {
    const key = [...this.workers.keys()].findLast((one) => one.startsWith(prefix));
    return key === undefined ? undefined : this.workers.get(key);
  }

  /** What the leads ruled, oldest first. */
  rulings(): { key: string; slug: string; ruling: Ruling }[] {
    return [...this.answers]
      .filter(([, { value }]) => typeof (value as Ruling | null)?.decision === "string")
      .sort(([, a], [, b]) => a.at - b.at)
      .map(([key, { value }]) => ({ key, slug: key.split("/")[0]!, ruling: value as Ruling }));
  }

  /** What the agents of an item handed on, oldest first. */
  handovers(slug: string): Handed[] {
    return [...this.answers]
      .flatMap(([key, { value, at }]) => {
        const handover = key.startsWith(`${slug}/`) ? (value as { handover?: Handover } | null)?.handover : undefined;
        return handover === undefined ? [] : [{ at, handed: { ...handover, step: key.slice(key.lastIndexOf("/") + 1) } }];
      })
      .sort((a, b) => a.at - b.at)
      .map(({ handed }) => handed);
  }

  /** An agent started on this step and gave no answer: what it did may still be lying around. */
  cutOff(key: string): boolean {
    return (this.started.get(key) ?? -1) > (this.answers.get(key)?.at ?? -1);
  }

  /** The agent the end of the last part of the run cut off on this step; only once, so that a conversation that is broken is not opened again and again. */
  cutOffWorker(key: string): Worker | undefined {
    const worker = this.cutOff(key) ? this.before.get(key) : undefined;
    this.before.delete(key);
    return worker;
  }

  /** Whether a resumable worker conversation is still queued for this cut-off step. */
  hasWorker(key: string): boolean {
    return this.cutOff(key) && this.before.has(key);
  }

  /** Pre-step worktree HEAD recorded before a step began, if any. */
  stepBase(key: string): string | undefined {
    return this.bases.get(key);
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
    const items = new Map<string, Past["open"][number]>();
    const past: Past = { open: [], settled: [], taken: {}, closed: 0, areas: [], rounds: { census: 0, merge: 0, close: 0, chief: 0 }, gaps: -1, sightings: {}, proposed: [], regressions: [], clashes: {}, tripped: {}, broken: {}, verified: {}, deps: {}, resources: [], owed: [], calls: 0, ...(this.versionUpgrade !== undefined && { versionUpgrade: this.versionUpgrade }) };
    for (const entry of this.entries) {
      if (entry.e === "queued") {
        items.set(entry.item.slug, { item: entry.item, round: entry.round, steps: 0 });
        past.taken[entry.item.slug] = { item: entry.item, round: entry.round };
        delete past.verified[entry.item.slug];
      } else if (entry.e === "verified") {
        past.verified[entry.slug] = {
          fp: entry.fp,
          done: entry.done,
          ...(entry.settledTimes !== undefined && { settledTimes: entry.settledTimes }),
          ...(entry.unchecked !== undefined && { unchecked: entry.unchecked }),
          ...(entry.targetHead !== undefined && { targetHead: entry.targetHead }),
        };
      } else if (entry.e === "suite") {
        past.lastSuite = { commit: entry.commit, ok: entry.ok, reds: entry.reds, ...(entry.onlyKnown !== undefined && { onlyKnown: entry.onlyKnown }) };
        if (entry.ok) past.suiteMinutes ??= entry.minutes;
      } else if (entry.e === "begin") past.calls += 1;
      else if (entry.e === "refused") past.calls -= 1;
      else if (entry.e === "census") [past.rounds.census, past.gaps] = [entry.round, entry.gaps];
      else if (entry.e === "chief") {
        const { e: _, at: _at, ...chief } = entry;
        past.chief = chief;
      } else if (entry.e === "area") {
        const { e: _, at: _at, ...area } = entry;
        past.areas.push(area);
        for (const slug of area.slugs)
          for (const one of [items.get(slug), past.taken[slug]]) if (one !== undefined) one.item = { ...one.item, area: area.id };
      } else if (entry.e === "tuned") past.tuned = { advice: entry.advice, effort: entry.effort, rounds: entry.rounds };
      else if (entry.e === "round") past.rounds[entry.office] = entry.round;
      else if (entry.e === "settled") {
        const { slug } = entry.settled;
        past.settled.push(entry.settled);
        delete past.verified[slug];
        if (entry.settled.outcome === "merged") for (const one of [slug, ...(entry.settled.note.closes ?? [])]) delete past.broken[one];
        if (entry.retry === undefined) items.delete(slug);
        else {
          // A merged item that was taken out of the target branch again is open once more.
          const open = items.get(slug) ?? (past.taken[slug] && { ...past.taken[slug], steps: 0 });
          if (open !== undefined) {
            items.set(slug, open);
            open.retry = entry.retry;
            open.on = entry.on;
          }
        }
      } else if (entry.e === "left") {
        items.delete(entry.slug);
        delete past.verified[entry.slug];
      }
      else if (entry.e === "parked") {
        const open = items.get(entry.slug);
        if (open !== undefined) [open.on, open.why] = [entry.on, entry.why];
      } else if (entry.e === "decided") {
        const { slug, text, without = [] } = entry;
        const open = items.get(slug);
        if (past.deps[slug] !== undefined) past.deps[slug] = past.deps[slug].filter((one) => !without.includes(one));
        if (open !== undefined) {
          if (open.retry !== undefined) open.retry = decided(open.retry, text);
          else open.item = { ...open.item, decision: text };
          open.item = { ...open.item, after: open.item.after?.filter((one) => !without.includes(one)) };
          open.on = open.on?.filter((one) => one !== OWNER && !without.includes(one));
          delete open.why;
        }
      } else if (entry.e === "deps") {
        past.deps[entry.slug] = [...new Set([...(past.deps[entry.slug] ?? []), ...entry.after])];
        const open = items.get(entry.slug);
        if (open !== undefined) open.item = { ...open.item, after: past.deps[entry.slug] };
        if (past.taken[entry.slug] !== undefined) past.taken[entry.slug]!.item = { ...past.taken[entry.slug]!.item, after: past.deps[entry.slug] };
      } else if (entry.e === "resource") past.resources.push(entry.sample);
      else if (entry.e === "clash") for (const file of entry.files) past.clashes[file] = (past.clashes[file] ?? 0) + 1;
      else if (entry.e === "broken") past.broken[entry.slug] = { tests: entry.tests, why: entry.why };
      else if (entry.e === "mended") past.broken = {};
      else if (entry.e === "owed") past.owed = entry.items;
      else if (entry.e === "places") past.places = entry.size;
      else if (entry.e === "tripped") for (const one of entry.over) past.tripped[one] = [...new Set([...(past.tripped[one] ?? []), entry.slug])];
      else if (entry.e === "closed") {
        past.closed = entry.upto;
        past.sightings = entry.sightings;
        past.proposed = entry.proposed;
        past.regressions = entry.regressions;
      }
    }
    for (const open of items.values()) {
      const prefix = stepKey(open.item.slug, open.retry, "");
      for (const key of this.answers.keys()) {
        if (!key.startsWith(prefix)) continue;
        open.steps += 1;
        if (key.startsWith(`${prefix}impl-`)) open.written = true;
      }
    }
    past.open = [...items.values()].sort((a, b) => b.steps - a.steps);
    return past;
  }

  private index(entry: Entry, at: number): void {
    if (entry.e === "answer") this.answers.set(entry.key, { value: entry.value, at });
    else if (entry.e === "begin") this.started.set(entry.key, at);
    else if (entry.e === "agent") {
      this.workers.delete(entry.key);
      this.workers.set(entry.key, entry.worker);
    } else if (entry.e === "step_base") this.bases.set(entry.key, entry.head);
  }
}

export function journalPath(dir: string, run: string): string {
  if (!/^[\w-]+$/.test(run)) throw new Error(`not a run id: ${run}`);
  return join(dir, `${run}.jsonl`);
}

export function hasJournal(dir: string, run: string): boolean {
  try {
    return statSync(journalPath(dir, run)).size > 0;
  } catch {
    return false;
  }
}

/** All that a run wrote, that of the runs it carries on included. */
export function readJournal(dir: string, run: string): Written[] {
  return parse(readFileSync(journalPath(dir, run), "utf8"));
}

/** The run that carried this one on last, or itself. */
export function latest(dir: string, run: string): string {
  const seen = new Set([run]);
  for (let id = run; ; ) {
    const next = readJournalMeta(dir, id)?.resumedAs;
    // A journal starts with all that the run before it wrote, so it may name itself.
    if (next === undefined || seen.has(next) || !hasJournal(dir, next)) return id;
    seen.add(next);
    id = next;
  }
}

/** Read portable run metadata from a journal file even if `board.json` was cleared across versions. */
export function readJournalMeta(dir: string, run: string): JournalMeta | undefined {
  let entries: Written[];
  try {
    entries = parse(readFileSync(journalPath(dir, run), "utf8"));
  } catch {
    return undefined;
  }
  const meta: JournalMeta = {};
  for (const entry of entries) {
    if (entry.e === "run") {
      meta.startedAt ??= entry.at;
      if (entry.args !== undefined) meta.args = entry.args;
      if (entry.appVersion !== undefined) meta.appVersion = entry.appVersion;
      if (entry.cwd !== undefined) meta.cwd = entry.cwd;
      if (entry.provider !== undefined) meta.provider = entry.provider;
      if (entry.sessionId !== undefined) meta.sessionId = entry.sessionId;
    } else if (entry.e === "stop_policy") {
      meta.stopPolicy = entry.policy;
    } else if (entry.e === "census") {
      meta.waves = entry.round;
    } else if (entry.e === "resumed_as") {
      meta.resumedAs = entry.run;
    }
  }
  return meta;
}

/** Record on `<from>.jsonl` that `<to>` took over so boardless cross-version resumes never double-start the same journal. */
export function markJournalResumed(dir: string, from: string, to: string): void {
  const path = journalPath(dir, from);
  if (!hasJournal(dir, from)) return;
  appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), e: "resumed_as", run: to })}\n`);
}

/** How many times in a row the run was carried on, or begun, without one step being finished. */
export function fruitless(dir: string, run: string): number {
  let times = 0;
  for (const entry of parse(readFileSync(journalPath(dir, run), "utf8"))) {
    if (entry.e === "run") times += 1;
    else if (entry.e === "answer") times = 0;
  }
  return times;
}

/** Journals kept, newest first: as many as the board keeps runs. */
const KEEP = 50;

function prune(dir: string): void {
  const all = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { path } of all.slice(KEEP)) rmSync(path);
}
