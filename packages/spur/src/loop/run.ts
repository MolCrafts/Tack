/**
 * What a run knows and all its rounds share: where every item is, what the
 * target branch is worth, how many agents there are. The rounds
 * (./lifecycle.ts, ./census.ts, ./merging.ts, …) each take from here what they
 * need. What is assigned anew while the run goes is in `state`.
 */
import { join } from "node:path";
import { projectDir } from "@tack/devkit";
import type { HostSteps } from "../core/engine.js";
import type { Fact, ItemState } from "../facts.js";
import type { Backlog } from "../backlog/backlog.js";
import type { Devices } from "./backends.js";
import { Briefs } from "./briefs.js";
import { Calls } from "./calls.js";
import { demand as demandOf } from "./demand.js";
import { DepGraph } from "./deps.js";
import { FatalRunError } from "./errors.js";
import type { Finisher } from "./finish.js";
import { gates as gatesOf } from "./gates.js";
import type { Repository } from "./git.js";
import type { Journal, NewArea, Office } from "./journal.js";
import { Leads } from "./lead.js";
import { office as officeOf } from "./office.js";
import { ParetoAllocator, type ParetoQuery, type ResourceClass } from "./pareto.js";
import { Places } from "./places.js";
import { schemas as schemasOf } from "./schemas.js";
import type { Settings } from "./settings.js";
import { setUp } from "./setup.js";
import { itemSteps } from "./steps.js";
import { Talk } from "./talk.js";
import { type ClusterStatus, firstSize, look, suited, type Traffic } from "./throttle.js";
import type { Direct, JobSizes, Trunk } from "./trunk.js";
import { Tuning } from "./tuning.js";
import { type Done, type Item, type Needed, type Outcome, OWNER, type Report, type ResourceLogEntry, type Settled, type StopPolicy, type Task, type Work } from "./types.js";

export interface LoopDeps {
  /** The run's arguments, read (./settings.ts). */
  settings: Settings;
  /** Runtime provenance, supplied by the plugin when local changes are enabled. */
  runtime?: { revision: string | null; process: string; started: number };
  journal: Journal;
  /** How the run is to end, where the one it carries on was told (./control.ts). */
  stop?: StopPolicy;
  /** The checkout. */
  cwd: string;
  repository: Repository;
  /** Where the items wait to be taken. */
  backlog: Backlog;
  /** Removes what items that ended left on disk. */
  finisher: Finisher;
  /** The target branch, where the run was given the commands to merge by (./trunk.ts). */
  trunk?(names: { target: string; prefix: string; shared: readonly string[]; sizes?: JobSizes }): Trunk;
  /** Model requests of the workers since the start, where their provider tells; undefined while several runs share its counter. */
  traffic?(): Traffic | undefined;
  /** How big the run's clusters are and what is on them, where it has any. */
  clusterLoad?(): Promise<Record<string, ClusterStatus>>;
  /** What this machine can build and run; default: it is looked at (./backends.ts). */
  devices?: Devices;
  /** A ceiling on agent calls set by the deployment, under the run's own. */
  maxCalls?: number;
  /** The run in numbers, in a few lines, for the chief. */
  measures(): string | undefined;
  /** Waits; rejects when `signal` aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

/** How often in a row a merge may go wrong, before its branches go in one at a time. */
export const MERGE_TRIES = 3;
/** Attempts at one item that may end because a step got no answer, before it is given up. */
export const SILENT_ATTEMPTS = 4;

/** Finished branches combined in one commit, on its way into the target branch. */
export interface Piece {
  commit: string;
  /** Agents in a row that did not settle or mend it. */
  tries: number;
  /** How often an agent mended what the check found in it: each time something else, as a rule. */
  mended?: number;
  /** Combined with nothing but the whole, so that a conflict nobody settles is met by the one branch that has it. */
  apart?: boolean;
  /** Not combined at all: with others the check failed again and again. */
  alone?: boolean;
}

export interface Queued {
  task: Task;
  work: Work;
  done: Done;
  /** Rounds that called it merged while the target branch does not hold it. */
  doubted?: number;
  /** The commit that brought it onto the target branch's, and the piece it is part of since. */
  merge?: string;
  piece?: Piece;
  /** As for its piece, while it has none. */
  tries?: number;
  apart?: boolean;
  alone?: boolean;
  /** It repairs what its merge broke, and why it is reviewed and verified again after it went in, if it is. */
  mends?: { again?: string };
}

/** A merge that broke the target branch, to be taken out of it. */
export interface Breaker {
  entry: Queued;
  why: string;
  tests: string[];
}

/** What an attempt that ended says about its item. */
export const stateOf = ({ outcome, note }: Settled): ItemState => (outcome !== "in_progress" ? outcome : note.waits_for !== undefined ? "parked" : "again");

/** What changes while the run goes. */
class State {
  /** Branches are being combined, by git alone. */
  joining = false;
  /** What the merge round under way took from the queue. */
  merging: readonly Queued[] = [];
  /** How many ended attempts the bookkeeping has. */
  booked = 0;
  lastGaps = 0;
  lastFresh = 0;
  lastFull = false;
  settledSinceCensus = 0;
  /** A merge may free what the ledger holds back until then; so may whatever happened before the run was carried on. */
  landedSinceCensus = false;
  emptyCensus = 0;
  failStreak = 0;
  mergesLost = 0;
  /** Set once: no further census (`dry`), or no further item at all (`halt`). */
  dry?: string;
  halt?: string;
  /** What broke the environment, when `halt` is `fatal_env`. */
  fatalError?: string;
  /** It ends once the steps and the merge under way are done (./control.ts). */
  draining = false;
  paused = false;
  /** How a person wants it to end. */
  stopPolicy?: StopPolicy;
  /** What the suites know: the last commit they passed on, the last they ran on, and the target's newest. */
  greenAt?: string;
  tested?: string;
  head?: string;
  /** Whether the last complete suites passed, and how often in a row they failed without anybody being found. */
  passed?: boolean;
  reds = 0;
  testing = false;
  /** What others committed to the target branch themselves while the run went. */
  outside: Direct[] = [];
  /** Merges in a row during whose check the target branch moved. */
  moves = 0;
  /** Why the target branch takes no merge, how long that has been so, and whether another try is due. */
  refusal?: { why: string; waited: number; due: boolean };
  /** Nobody waits for it any more: the run ends with these branches green and not merged. */
  gaveUp = false;
  /** What broke the loop itself. */
  broken?: { error: unknown };
  /** A project decision must not queue behind a Spur implementation. */
  chiefEditing = false;
  /** What the chief has in force (./chief.ts): how many of `settled` it has seen, the share of each area, what goes first, and that nothing new begins. */
  reviewed = 0;
  shares = new Map<string, number>();
  first: string[] = [];
  holdNew = false;
  /** What it did since its last report, as Tack carried it out: the report says it, whatever the chief remembers. */
  decided: string[] = [];
  report?: Report;
  /** What the last stage could not remove, and why. */
  unswept: { slug: string; why: string }[] = [];
  clusterLoad = new Map<string, ClusterStatus>();
  /** The cluster of each item: its builds are there. */
  clusterOf = new Map<string, string>();
}

export interface Parked {
  task: Task;
  on: string[];
  /** What there is to decide, where the task does not say it. */
  why?: string;
}

export type Run = Exclude<Awaited<ReturnType<typeof openRun>>, { stopped: unknown }>;

export async function openRun(steps: HostSteps, deps: LoopDeps) {
  const { signal, log, phase, fact } = steps;
  const { journal, repository, settings } = deps;
  const { agents, maxWaves, areas, fields, branchPrefix, clusters } = settings;
  const past = journal.past();
  const state = new State();
  state.lastGaps = past.gaps;
  state.lastFresh = past.open.length;
  state.landedSinceCensus = past.rounds.census > 0;
  if (!settings.newItems) state.dry = "finished_begun";

  /** Another area, where the chief takes a part out of one. The lists are one object for everybody who reads them. */
  const enlist = ({ id, name }: { id: string; name: string }) => {
    // Without areas the whole target was the only one: it is the first of them now.
    if (areas.length === 0) areas.push(...fields);
    for (const list of new Set([areas, fields])) list.push({ id, name });
  };
  for (const area of past.areas) enlist(area);
  const schemas = schemasOf(areas, settings.chiefChange !== undefined);
  const places = new Places(deps.traffic === undefined ? agents : Math.min(past.places ?? firstSize(agents), agents));

  /** Rejects when the run is cancelled; whoever waits for a place then finds that out and leaves. */
  const cancelled = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
      places.resize(Infinity);
      places.open();
    }, { once: true });
  });
  cancelled.catch(() => undefined);
  const wait = (ms: number): Promise<void> => deps.wait(ms, signal);

  const running = new Set<Promise<void>>();
  const spawn = (work: Promise<void>) => {
    const task: Promise<void> = work
      .catch((error: unknown) => {
        // A broken environment has stopped the run already (`onFatal`).
        if (!(error instanceof FatalRunError)) state.broken ??= { error };
      })
      .finally(() => running.delete(task));
    running.add(task);
  };
  let woken = Promise.withResolvers<void>();
  /** Has the loop look again at what may start. */
  const wake = (): void => woken.resolve();
  /** Until something finishes, or somebody has the loop look again. */
  const next = async (): Promise<void> => {
    await Promise.race([...running, cancelled, woken.promise]);
    woken = Promise.withResolvers();
  };
  /** The environment broke: whoever waits for another try gives up, and the run ends with every item as it was. */
  const onFatal = (error: FatalRunError): void => {
    state.halt = "fatal_env";
    state.fatalError ??= error.message;
    broke.reject(error);
    wake();
  };
  const broke = Promise.withResolvers<never>();
  broke.promise.catch(() => undefined);

  /** Waiting for a place, those that go on before those nobody has begun; and at work. */
  const pool: Task[] = [];
  const writing = new Map<string, Task>();
  /** Its lead has yet to say whether it is merged, or how it goes on. */
  const approving = new Map<string, Task>();
  const mergeQueue: Queued[] = [];
  /** Green, but an agent has to settle its merge first. */
  const reconciling = new Map<string, Queued>();
  /** Merged ones that broke the target branch, to be taken out of it. */
  const breakers: Breaker[] = [];
  /** Unfinished items that cannot go on before the slugs in `on` are merged, or before it is decided how (OWNER). */
  const parked = new Map<string, Parked>();
  const depsGraph = new DepGraph(past.deps);
  /** Slugs merged by another run on a shared backlog and already present on the target branch. */
  const remoteMerged = new Set<string>();
  /** The files of every item from its first edit until its branch is merged or given up. */
  const claims = new Map<string, { touches: string[]; rewrites: string[] }>();
  /** Merged, and not yet part of a commit that passed the complete suites. */
  const untested = new Map<string, Queued>();
  /** The tests that fail on the target branch because of a merge that could not be taken out, by item. */
  const knownRed = new Map(Object.entries(past.broken).map(([slug, { tests }]) => [slug, tests]));
  /** Conflicts per file, over the whole run. */
  const clashes = { ...past.clashes };
  const waits = new Set<string>();
  /** Every attempt that ended, in order; the bookkeeping has the first `state.booked`. */
  const settled: Settled[] = [];
  const areaOf = new Map<string, string>();
  /** Slugs of items this run took at any time. */
  const taken = new Set<string>();
  /** Findings by key: how often each was seen. A recurring one becomes one queued tooling item. */
  const sightings = { ...past.sightings };
  const proposed = [...past.proposed];
  const regressions = [...past.regressions];
  const rounds = { ...past.rounds };
  const busy: Record<Office, boolean> = { census: false, merge: false, close: false, chief: false };

  /** A merge that was taken out again does not count: the item has a later entry. */
  const of = (outcome: Outcome, among: readonly Settled[] = settled) => among.filter((entry) => entry.outcome === outcome && (outcome !== "merged" || settled.findLast((one) => one.slug === entry.slug) === entry));
  const landed = () => of("merged").map((entry) => entry.slug);
  const tell = (slug: string, change: Omit<Extract<Fact, { fact: "item" }>, "fact" | "slug">) => fact({ fact: "item", slug, ...change });
  const isTooling = (task: Task) => task.item.kind === "tooling";
  const isSplit = (item: Item) => item.slug.startsWith("split-");
  const fieldOf = (slug: string) => areaOf.get(slug) ?? fields[0]!.id;
  const gates = gatesOf(settings);
  /** The files an item edits, as far as the census knows: a file that is split belongs to nobody else meanwhile. */
  const touchesOf = (item: Item): Pick<Task, "touches" | "rewrites"> => {
    const touches = gates.claimOf([...(item.touches ?? []), ...(isSplit(item) && !item.touches?.length && item.files ? [item.files] : [])]);
    return { touches, rewrites: isSplit(item) ? touches : [] };
  };
  /** Approved, and not in the target branch yet. */
  const merging = () => [...state.merging, ...mergeQueue, ...reconciling.values()].map((entry) => entry.task);
  const held = () => [...pool, ...writing.values(), ...approving.values(), ...merging(), ...[...parked.values()].map((entry) => entry.task)];
  /** Whether something is still to be done with it: then its branch and worktree stay. */
  const inHand = (slug: string) => held().some((task) => task.item.slug === slug);
  const inFlight = () => writing.size + approving.size;
  /** Every gap the target branch no longer has. */
  const there = () => new Set([...of("merged").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]), ...remoteMerged]);

  const ground = await setUp({ ...deps, log });
  if ("stopped" in ground) return ground;
  const { branch, usable, usableNames, where } = ground;
  fact({ fact: "setup", backends: usable.map((b) => ({ name: b.name, where: where(b) })), areas, ...(maxWaves !== Infinity && { maxRounds: maxWaves }) });
  if (places.size < agents) fact({ fact: "places", size: places.size });
  const told = (item: Item, round: number) => ({ ...(item.area && { area: item.area }), backends: item.backends ?? usableNames, round, ...(item.continue_branch && { continued: true }) });

  const tuning = new Tuning(
    {
      journal, areaOf: fieldOf,
      ended: (slug) => settled.some((one) => one.slug === slug) && !inHand(slug),
      proven: (slug) => settled.findLast((one) => one.slug === slug)?.outcome !== "in_progress" &&
        !untested.has(slug) && !knownRed.has(slug) && !breakers.some(({ entry }) => entry.done.slug === slug),
      said: settings.said, usualRounds: settings.maxRepairRounds,
    },
    past.tuned,
  );
  const calls = new Calls({
    call: steps.call, places, journal, log, signal,
    wait: (ms) => Promise.race([wait(ms), broke.promise]),
    queued: (slug, phase) => fact({ fact: "next", slug, phase }),
    first: (slug) => knownRed.has(slug),
    effort: (label, phase) => tuning.effortOf(label, phase),
    onFatal,
  });
  const budgetLeft = () => Math.min(settings.maxAgents, deps.maxCalls ?? Infinity) - calls.used;
  // What one item may still cost; a new one starts only when it and everything in flight can be paid for.
  // A worker, a reviewer, its lead twice and the merge; and two for each round of repair.
  const perItem = 5 + 2 * settings.maxRepairRounds;
  const affordable = () => budgetLeft() - inFlight() * perItem >= perItem + 5;

  /** Where the items of an area stand, a line each: those at work, and the last that ended. */
  const standing = (area: string): string[] => {
    const lines = (state: string, tasks: Iterable<Task>) =>
      [...tasks].filter(({ item }) => fieldOf(item.slug) === area).map(({ item, retry }) => `${item.slug}: ${state}${retry ? ` (attempt ${retry.attempt + 1}; the last one stopped at: ${retry.why})` : ""}: ${item.title}`);
    const ended = settled.filter(({ slug, outcome }, i) => outcome !== "in_progress" && fieldOf(slug) === area && settled.findLastIndex((one) => one.slug === slug) === i);
    return [
      ...lines("waits to be begun", pool),
      ...lines("at work", writing.values()),
      ...lines("waits for your word", approving.values()),
      ...lines("approved, waits for its merge", merging()),
      ...[...parked.values()].flatMap(({ task, on }) => lines(`set aside until ${on.join(", ")}`, [task])),
      ...ended.slice(-20).map(({ slug, outcome, note }) => `${slug}: ${outcome}${outcome === "merged" ? "" : ` (${note.why ?? "no reason given"})`}`),
    ];
  };
  const briefs = new Briefs(fields, projectDir(deps.cwd, "spur", "areas"));
  const leads = new Leads({ areas: fields, law: ground.law, schemas, calls, journal, briefs, standing, advice: (area) => tuning.for("lead", area), log, fact });
  /** The chief of staff: its looks at the run and its decisions are one conversation. */
  const chiefTalk = new Talk("chief", { calls, journal });
  const office = officeOf({ settings, schemas, ground, serve: calls.serve, briefs });

  const pareto = new ParetoAllocator(past.resources, {
    logPath: join(deps.cwd, ".tack", "spur", "resources.jsonl"),
    onRecord: (sample) => journal.write({ e: "resource", sample }),
  });
  const sizing = (slug: string, taskClass: ResourceClass, backend?: string): ParetoQuery => {
    const stickyCluster = state.clusterOf.get(slug);
    // Those that begin in the same moment count too, though they have no job yet.
    const soon = Math.min(places.size, writing.size + pool.length);
    const here = [...writing.keys()].filter((one) => state.clusterOf.get(one) === stickyCluster).length;
    // An item stays where its first job went; a check of the whole tree has no item and builds on the CPU.
    return { slug, taskClass, backend, clusters: stickyCluster === undefined ? suited(clusters, state.clusterLoad, false) : [stickyCluster], clusterLoad: state.clusterLoad, stickyCluster, items: clusters.length < 2 ? soon : Math.max(here, Math.ceil(soon / clusters.length)), defaults: settings.compute };
  };
  /** Each job's log is summed up as it comes in: what it used, and what the project's next one of its kind asks for. */
  const recordResources = (slug: string, phase: string, entries: readonly ResourceLogEntry[] | undefined) => {
    for (const { taskClass, backend, outcome, requested, runS, cpuUtilPct, peakRssGib } of pareto.ingestStep(slug, phase, entries, settings.compute, state.clusterOf.get(slug))) {
      const next = taskClass === "bench" ? undefined : pareto.recommend(sizing(slug, taskClass, backend));
      const used = [`${requested.cpus}c/${requested.memory_gib}G/${requested.gpus}g`, runS !== undefined && `${runS}s`, cpuUtilPct !== undefined && `cpu=${cpuUtilPct}%`, peakRssGib !== undefined && `rss=${peakRssGib}G`].filter(Boolean).join(" ");
      log(`pareto ${slug} (${taskClass}${backend ? `/${backend}` : ""}): ${outcome} [${used}]${next ? `; next ${next.point.cpus}c/${next.point.memory_gib}G: ${next.reason}` : ""}`);
    }
  };
  const sizes: JobSizes = {
    ask: (kind) => pareto.recommend(sizing("", kind)).point,
    tell: (kind, name, { cpus, memory_gib }, output) => {
      if (output.includes("SPUR_USE ")) recordResources(name, kind, [{ task_class: kind, cpus, memory_gib, gpus: 0, raw_log_excerpt: output }]);
    },
  };
  // The first jobs are sized by it.
  await look({ state, deps });

  const trunk = deps.trunk?.({ target: branch, prefix: branchPrefix, shared: settings.sharedFiles, ...(clusters.length > 0 && { sizes }) });
  state.head = await (trunk ? trunk.head() : repository.head(branch));
  state.tested = state.greenAt = await trunk?.green();
  // The suites ran on this very commit, and running them again would tell nothing new.
  const { lastSuite } = past;
  if (lastSuite !== undefined && lastSuite.commit === state.head && (lastSuite.ok || lastSuite.onlyKnown || lastSuite.reds >= 3)) [state.tested, state.passed, state.reds] = [state.head, lastSuite.ok, lastSuite.reds];
  const demand = demandOf(deps.backlog, { log, wait });

  /** Those that need a place: whoever waits for a word of the lead gave up its own, and one just being taken on needs it in a moment. */
  const placed = (tasks: Iterable<Task>) => [...tasks].filter(({ item: { slug } }) => !leads.waits(slug) || leads.waits(slug, "claim"));
  const plain = (tasks: Iterable<Task>) => [...tasks].filter((task) => !isTooling(task)).length;
  /** What items set aside wait for and nobody brings, the one that holds up the most of them first. `known`: what is at work or ended. */
  const needed = (known: ReadonlySet<string>): Needed[] => {
    const here = there();
    const missing = new Set([...parked.values()].flatMap(({ on }) => on).filter((one) => one !== OWNER && !known.has(one) && !here.has(one)));
    return [...missing].map((slug) => ({ slug, by: depsGraph.allDependents(slug).filter((one) => parked.has(one)) })).sort((a, b) => b.by.length - a.by.length);
  };
  /** Items nobody has begun, because what they build on is not merged. */
  const skipped = () => [...parked].flatMap(([slug, { task, on }]) => (task.retry === undefined && !task.begun && !on.includes(OWNER) ? [{ slug, after: on }] : []));

  // Two items may edit one file: git merges it, and the merge step settles the rest. Only a rewrite needs the file alone.
  const conflict = (task: Task) => {
    // A branch that goes on has its edits already: waiting would spare no conflict.
    if (task.retry !== undefined || task.begun || task.item.continue_branch) return undefined;
    for (const [slug, other] of claims) {
      const path = slug === task.item.slug ? undefined : (gates.overlap(task.touches, other.rewrites) ?? gates.overlap(task.rewrites, other.touches));
      if (path !== undefined) return { slug, path };
    }
    // A file that is to be split comes free for that only when nobody new starts on it.
    const split = pool.find((one) => one !== task && !resting(one) && isSplit(one.item) && gates.overlap(task.touches, one.rewrites) !== undefined);
    return split === undefined || isSplit(task.item) ? undefined : { slug: split.item.slug, path: gates.overlap(task.touches, split.rewrites)! };
  };
  /** How many items being written share a file with this one: the fewest go first. */
  const crowd = (task: Task) => [...claims].filter(([slug, other]) => slug !== task.item.slug && gates.overlap(task.touches, other.touches) !== undefined).length;
  /** After the last census round the run winds down, unless it goes on with a shared backlog: what fails now waits for the next run. What an earlier part of this run left gets its attempt, and so does what other items wait for: they were picked too. */
  const resting = (task: Task) => !demand.shared && task.retry !== undefined && task.carried !== true && rounds.census >= maxWaves && !depsGraph.dependents(task.item.slug).some((slug) => parked.has(slug));

  const item = itemSteps({
    ...ground, settings, schemas, gates, briefs, recordResources, log,
    ask: calls.step,
    lead: leads.ask,
    missing: (slugs) => slugs.filter((slug) => !there().has(slug)),
    worker: (key) => journal.worker(key),
    ...(trunk && { check: (worktree) => trunk.check(worktree) }),
    // Work on something that was merged a moment ago starts from the target branch: the green commit may not have it yet.
    place: (slug, its, base) => deps.finisher.place(settings.worktrees.replace("<repo>", deps.cwd), slug, its, base),
    vacate: deps.finisher.vacate,
    base: (one) => (state.greenAt === undefined || one.after?.length ? branch : `${branchPrefix}green`),
    resourceHint: ({ slug, backends = usableNames }, taskClass, backend) => {
      if (clusters.length === 0 && !settings.remoteOn) return "";
      // Its first job says where the item stays: all its backends are built and compared on one machine.
      const machines = suited(clusters, state.clusterLoad, backends.some((name) => name !== "cpu"));
      const cluster = pareto.pickBestCluster(slug, taskClass, backend, machines, state.clusterLoad, state.clusterOf);
      if (cluster !== undefined) state.clusterOf.set(slug, cluster);
      return pareto.promptBlock(sizing(slug, taskClass, backend));
    },
    low: () => budgetLeft() <= writing.size * 3,
    roundsOf: ({ slug }) => tuning.roundsOf(slug),
    advice: ({ slug }, label) => tuning.for(label, fieldOf(slug)),
  });

  // The ledger has one writer at a time: census, retro and ledger steps take turns.
  let ledgerTurn: Promise<unknown> = Promise.resolve();
  const withLedger = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = ledgerTurn.then(work);
    ledgerTurn = turn.catch(() => undefined);
    return turn;
  };
  const begin = (kind: Office): number => {
    busy[kind] = true;
    rounds[kind] += 1;
    if (kind !== "census") journal.write({ e: "round", office: kind, round: rounds[kind] });
    return rounds[kind];
  };
  /** A part of an area gets a lead of its own, with these items. */
  const addArea = ({ id, name, from, slugs }: NewArea): void => {
    enlist({ id, name });
    // The answers may name it from now on.
    Object.assign(schemas, schemasOf(areas, settings.chiefChange !== undefined));
    briefs.add({ id, name }, from);
    for (const task of held().filter((one) => slugs.includes(one.item.slug))) {
      task.item = { ...task.item, area: id };
      areaOf.set(task.item.slug, id);
      tell(task.item.slug, { area: id });
    }
    journal.write({ e: "area", id, name, from, slugs });
    fact({ fact: "areas", areas: [...areas] });
  };

  return {
    state, deps, settings, past, journal, repository, signal, log, phase, fact, wait, onFatal, pareto,
    ground, schemas, chiefTalk, tuning, addArea, standing, branch, usable, usableNames, where,
    verifyFp: JSON.stringify([branch, usableNames]),
    gates, places, calls, office, briefs, leads, trunk, item, demand,
    pool, writing, approving, mergeQueue, reconciling, breakers, knownRed, parked, depsGraph, remoteMerged, claims, untested, clashes, waits,
    settled, areaOf, taken, sightings, proposed, regressions, rounds, busy,
    of, landed, tell, told, isTooling, isSplit, touchesOf, plain, placed, held, there, needed, skipped, conflict, crowd, resting, inHand, inFlight, affordable,
    running, spawn, withLedger, begin, next, wake,
  };
}
