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
import { local } from "../backlog/local.js";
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
import { ParetoAllocator, type ParetoQuery, type ResourceClass, type ResourceObservation } from "./pareto.js";
import { Places } from "./places.js";
import { runPreflight } from "./preflight.js";
import { schemas as schemasOf } from "./schemas.js";
import type { Settings } from "./settings.js";
import { setUp } from "./setup.js";
import { itemSteps } from "./steps.js";
import { Talk } from "./talk.js";
import { type ClusterStatus, firstSize, look, type Traffic } from "./throttle.js";
import type { Direct, JobSizes, Trunk } from "./trunk.js";
import { Tuning } from "./tuning.js";
import { type Done, type Item, type Needed, type Outcome, OWNER, type PauseMode, type Report, type ResourceLogEntry, type Settled, type StopPolicy, type Task, type Work } from "./types.js";

export interface LoopDeps {
  /** The run's arguments, read (./settings.ts). */
  settings: Settings;
  /** Runtime provenance, supplied by the plugin when local changes are enabled. */
  runtime?: { revision: string | null; process: string; started: number };
  journal: Journal;
  /** Checkout directory for deterministic preflight checks (optional in stubbed unit tests). */
  cwd?: string;
  repository: Repository;
  /** Where the items wait to be taken. Default: this run's own. */
  backlog?: Backlog;
  /** Removes what items that ended left on disk. */
  finisher?: Finisher;
  /** The target branch, where the run was given the commands to merge by (./trunk.ts). */
  trunk?(names: { target: string; prefix: string; shared: readonly string[]; sizes?: JobSizes }): Trunk;
  /** Model requests of the workers since the start: how many were served, how many got no answer. Returns undefined when multiple runs share a single provider counter. */
  traffic?(): Traffic | undefined;
  /** Optional periodic probe returning live queue depth & availability per compute cluster. */
  clusterLoad?(): Promise<Record<string, ClusterStatus> | undefined>;
  /** A ceiling on agent calls set by the deployment, under the run's own. */
  maxCalls?: number;
  /** The run in numbers, in a few lines, for the chief. */
  measures?(): string | undefined;
  /** Waits; rejects when `signal` aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

/** Merge rounds that may go wrong in a row, before the branches are merged one at a time to find the one that breaks them. */
export const MERGE_TRIES = 3;
/** Attempts at one item that may end because a step got no answer, before it is given up. */
export const SILENT_ATTEMPTS = 4;

export interface Queued {
  task: Task;
  work: Work;
  done: Done;
  /** Rounds that called it merged while the target branch does not hold it. */
  doubted?: number;
  /** How often an agent settled its merge, and what it said has to be checked again. */
  settledTimes?: number;
  unchecked?: boolean;
  /** The target branch itself failed the quick check at this commit: it waits for another one. */
  notOn?: string;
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
interface State {
  /** What the merge round under way took from the queue. */
  merging: readonly Queued[];
  /** How many ended attempts the bookkeeping has. */
  booked: number;
  lastGaps: number;
  lastFresh: number;
  lastFull: boolean;
  settledSinceCensus: number;
  /** A merge may free what the ledger holds back until then; so may whatever happened before the run was carried on. */
  landedSinceCensus: boolean;
  emptyCensus: number;
  failStreak: number;
  mergesLost: number;
  /** Set once: no further census (`dry`), or no further item at all (`halt`). */
  dry: string | undefined;
  halt: string | undefined;
  /** Graceful `--after-steps` draining: stop dispatching new work while in-flight steps and active merges finish. */
  draining: boolean;
  /** Live pause state (`true` freezes new steps & dispatches until resumed or stopped). */
  paused: boolean;
  pauseMode?: PauseMode;
  /** Active stop policy requested by the user. */
  stopPolicy?: StopPolicy;
  /** Triggers graceful `after_steps` drain even when requested via `tell()`. */
  requestAfterSteps?: () => void;
  /** Resolves all waiters waiting on `paused === false`. */
  releasePause: () => void;
  /** Fatal environment error message when `halt === "fatal_env"`. */
  fatalError: string | undefined;
  /** What the suites know: the last commit they passed on, the last they ran on, and the target's newest. */
  greenAt: string | undefined;
  tested: string | undefined;
  head: string | undefined;
  reds: number;
  /** What others committed to the target branch themselves while the run went. */
  outside: Direct[];
  /** Whether the last complete suites passed. */
  passed: boolean | undefined;
  /** Merges in a row during whose check the target branch moved. */
  moves: number;
  /** Why the target branch takes no merge, how long that has been so, and whether another try is due. */
  refusal: { why: string; waited: number; due: boolean } | undefined;
  /** Nobody waits for it any more: the run ends with these branches green and not merged. */
  gaveUp: boolean;
  testing: boolean;
  /** A project decision must not queue behind a Spur implementation. */
  chiefEditing?: boolean;
  /** What broke the loop itself. */
  broken: { error: unknown } | undefined;
  /** What the chief has in force (./chief.ts): how many of `settled` it has seen, the share of each area, what goes first, and that nothing new begins. */
  reviewed: number;
  shares: Map<string, number>;
  first: string[];
  holdNew: boolean;
  /** What it did since its last report, as Tack carried it out: the report says it, whatever the chief remembers. */
  decided: string[];
  /** Its last report. */
  report: Report | undefined;
  /** What the last stage could not remove, and why. */
  unswept: { slug: string; why: string }[];
  /** Live remote compute cluster queue depth & open status from periodic health probes. */
  clusterLoad: Map<string, ClusterStatus>;
  /** Sticky cluster assignment per item slug (preserving incremental build caches across steps). */
  clusterOf: Map<string, string>;
  /** True while a bounded recovery watcher is waiting for remote compute clusters to return. */
  remoteWait: boolean;
}

export interface Parked {
  task: Task;
  on: string[];
  /** What there is to decide, where the task does not say it. */
  why?: string;
  /** Its tests pass and something is held against it: it may be merged all the same. */
  verified?: { task: Task; work: Work; done: Done };
}

export type Run = Extract<Awaited<ReturnType<typeof openRun>>, { state: State }>;

export async function openRun(steps: HostSteps, deps: LoopDeps) {
  const { signal, log, phase, fact } = steps;
  const { journal, repository, settings } = deps;
  const { agents, maxWaves, newItems, areas, branchPrefix, verifiers, reviewOn, optimizeRounds } = settings;
  const maxCalls = Math.min(settings.maxAgents, deps.maxCalls ?? Infinity);
  const gates = gatesOf(settings);
  const past = journal.past();
  /** Another area, where the chief takes a part out of one. The lists are one object for everybody who reads them. */
  const enlist = ({ id, name }: { id: string; name: string }) => {
    // Without areas the whole target was the only one: it is the first of them now.
    if (areas.length === 0) areas.push(...settings.fields);
    for (const list of new Set([areas, settings.fields])) list.push({ id, name });
  };
  for (const area of past.areas) enlist(area);
  const schemas = schemasOf(areas, settings.chiefChange !== undefined);
  const pareto = new ParetoAllocator(past.resources, {
    ...(deps.cwd !== undefined && { logPath: join(deps.cwd, ".tack", "spur", "resources.jsonl") }),
    onRecord: (sample: ResourceObservation) => journal.write({ e: "resource", sample }),
  });
  const places = new Places(deps.traffic === undefined ? agents : Math.min(past.places ?? firstSize(agents), agents));
  const wait = (ms: number): Promise<void> => deps.wait(ms, signal);
  const demand = demandOf(deps.backlog ?? local, { log, wait });
  /** The tests that fail on the target branch because of a merge that could not be taken out, by item. */
  const knownRed = new Map<string, string[]>(Object.entries(past.broken).map(([slug, { tests }]) => [slug, tests]));
  const pre = await runPreflight(repository, settings, deps.cwd);
  if (!pre.ok) return { stopped: { status: "blocked", summary: pre.reason! } };

  const fatalAbort = new AbortController();
  const fatalHit = new Promise<never>((_, reject) => {
    fatalAbort.signal.addEventListener("abort", () => reject(fatalAbort.signal.reason as Error), { once: true });
  });
  fatalHit.catch(() => undefined);
  const callWait = (ms: number): Promise<void> => {
    if (fatalAbort.signal.aborted) return Promise.reject(fatalAbort.signal.reason as Error);
    return Promise.race([deps.wait(ms, signal), fatalHit]);
  };
  let onFatal: (error: Error) => void = (error) => {
    if (!fatalAbort.signal.aborted) fatalAbort.abort(error);
  };
  const liveControl: { state?: State } = {};
  const pauseWaiters = new Set<() => void>();
  const waitIfPaused = (): Promise<void> | undefined => {
    signal.throwIfAborted();
    if (!liveControl.state?.paused) return undefined;
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        signal.removeEventListener("abort", onAbort);
        pauseWaiters.delete(done);
        resolve();
      };
      const onAbort = () => {
        pauseWaiters.delete(done);
        reject(signal.reason as Error);
      };
      pauseWaiters.add(done);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
  const releasePause = (): void => {
    for (const done of [...pauseWaiters]) done();
    pauseWaiters.clear();
  };

  const tuning = new Tuning(
    {
      journal, areaOf: (slug) => areaOf.get(slug) ?? settings.fields[0]!.id,
      ended: (slug) => settled.some((one) => one.slug === slug) && !inHand(slug),
      proven: (slug) => settled.findLast((one) => one.slug === slug)?.outcome !== "in_progress" &&
        !untested.has(slug) && !knownRed.has(slug) && !breakers.some(({ entry }) => entry.done.slug === slug),
      said: settings.said, usualRounds: settings.maxRepairRounds,
    },
    past.tuned,
  );
  const calls = new Calls({
    call: steps.call,
    places,
    journal,
    log,
    signal,
    wait: callWait,
    queued: (slug, phase) => fact({ fact: "next", slug, phase }),
    first: (slug) => knownRed.has(slug),
    effort: (label, phase) => tuning.effortOf(label, phase),
    onFatal: (error) => onFatal(error),
    waitIfPaused,
    isDraining: () => liveControl.state?.draining === true,
  });

  let ground;
  try {
    ground = await setUp({ settings, schemas, ask: calls.step, phase, log });
  } catch (error) {
    if (error instanceof FatalRunError) return { stopped: { status: "fatal_env", fatal_error: error.message } };
    throw error;
  }
  if (ground.stopped !== undefined) return ground;
  const { branch, usable, usableNames, where } = ground;
  fact({ fact: "setup", backends: usable.map((b) => ({ name: b.name, where: where(b) })), areas, ...(maxWaves !== Infinity && { maxRounds: maxWaves }) });
  if (places.size < agents) fact({ fact: "places", size: places.size });
  const briefs = new Briefs(settings.fields, deps.cwd === undefined ? undefined : projectDir(deps.cwd, "spur", "areas"));
  const leads = new Leads({ areas: settings.fields, law: ground.law, schemas, calls, journal, briefs, standing: (area) => standing(area), advice: (area) => tuning.for("lead", area), log, fact });
  /** The chief of staff: its looks at the run and its decisions are one conversation. */
  const chiefTalk = new Talk("chief", { calls, journal });
  const office = officeOf({ settings, schemas, ground, serve: calls.serve, briefs });
  const sizing = (slug: string, taskClass: ResourceClass, backend?: string): ParetoQuery => {
    const at = state.clusterOf.get(slug);
    // Those that begin in the same moment count too, though they have no job yet.
    const soon = Math.min(places.size, writing.size + ready.length + pool.length);
    const here = [...writing.keys()].filter((one) => state.clusterOf.get(one) === at).length;
    return {
      slug,
      taskClass,
      backend,
      clusters: settings.clusters,
      clusterLoad: state.clusterLoad,
      stickyCluster: at,
      items: settings.clusters.length < 2 ? soon : Math.max(here, Math.ceil(soon / settings.clusters.length)),
      defaults: settings.compute,
    };
  };
  /** Each job's log is summed up as it comes in: what it used, and what the project's next one of its kind asks for. */
  const recordResources = (slug: string, phase: string, entries: readonly ResourceLogEntry[] | undefined) => {
    for (const obs of pareto.ingestStep(slug, phase, entries, settings.compute, state.clusterOf.get(slug))) {
      const next = obs.taskClass === "bench" ? undefined : pareto.recommend(sizing(slug, obs.taskClass, obs.backend));
      log(`pareto ${slug} (${obs.taskClass}${obs.backend ? `/${obs.backend}` : ""}): ${obs.outcome} [${obs.requested.cpus}c/${obs.requested.memory_gib}G/${obs.requested.gpus}g${obs.runS !== undefined ? ` ${obs.runS}s` : ""}${obs.cpuUtilPct !== undefined ? ` cpu=${obs.cpuUtilPct}%` : ""}${obs.peakRssGib !== undefined ? ` rss=${obs.peakRssGib}G` : ""}]${next ? `; next ${next.point.cpus}c/${next.point.memory_gib}G: ${next.reason}` : ""}`);
    }
  };
  const sizes: JobSizes = {
    ask: (kind) => pareto.recommend(sizing("", kind)).point,
    tell: (kind, name, asked, output) => {
      if (output.includes("SPUR_USE ")) recordResources(name, kind, [{ task_class: kind, cpus: asked.cpus, memory_gib: asked.memory_gib, gpus: 0, raw_log_excerpt: output }]);
    },
  };
  const trunk = settings.merge && deps.trunk?.({ target: branch, prefix: branchPrefix, shared: settings.sharedFiles, ...(settings.clusters.length > 0 && { sizes }) });
  const greenAt = await trunk?.green();
  const head = trunk !== undefined ? await trunk.head() : await repository.head(branch);
  const reuseSuite = head !== undefined && past.lastSuite?.commit === head && (past.lastSuite.ok || past.lastSuite.onlyKnown === true || past.lastSuite.reds >= 3);
  const verifyFp = JSON.stringify([branch, usableNames, optimizeRounds, reviewOn, verifiers]);

  const state: State = {
    merging: [],
    booked: 0,
    lastGaps: past.gaps,
    lastFresh: past.open.length,
    lastFull: false,
    settledSinceCensus: 0,
    landedSinceCensus: past.rounds.census > 0,
    emptyCensus: 0,
    failStreak: 0,
    mergesLost: 0,
    dry: newItems ? undefined : "finished_begun",
    halt: undefined,
    draining: false,
    paused: false,
    pauseMode: undefined,
    stopPolicy: undefined,
    requestAfterSteps: undefined,
    releasePause,
    fatalError: undefined,
    greenAt,
    tested: reuseSuite ? head : greenAt,
    head,
    reds: reuseSuite ? past.lastSuite!.reds : 0,
    outside: [],
    passed: reuseSuite ? past.lastSuite!.ok : undefined,
    moves: 0,
    refusal: undefined,
    gaveUp: false,
    testing: false,
    broken: undefined,
    reviewed: 0,
    shares: new Map(),
    first: [],
    holdNew: false,
    decided: [],
    report: undefined,
    unswept: [],
    clusterLoad: new Map(),
    clusterOf: new Map(),
    remoteWait: false,
  };
  // The first jobs are sized by it: before anything begins, not at the first health check.
  await look(state.clusterLoad, deps.clusterLoad);
  liveControl.state = state;

  // Found by a census, not yet read; read, waiting for a place; and at work.
  const pool: Task[] = [];
  const ready: Task[] = [];
  const researching = new Map<string, Task>();
  const writing = new Map<string, Task>();
  /** Verified, and its lead has yet to say whether it is merged. */
  const approving = new Map<string, Task>();
  const mergeQueue: Queued[] = [];
  /** Green, but an agent has to settle its merge first. */
  const reconciling = new Map<string, Queued>();
  /** Merged ones that broke the target branch, to be taken out of it. */
  const breakers: Breaker[] = [];
  /** Unfinished items that cannot go on before the slugs in `on` are merged, or before it is decided how (OWNER). */
  const parked = new Map<string, Parked>();
  /** Those an agent was asked about: once, until it is decided. */
  const deciding = new Set<string>();
  /** Dynamic dependency graph (`slug -> prerequisite slugs`) updated as items are taken or discover prerequisites. */
  const depsGraph = new DepGraph(past.deps);
  /** Slugs merged by another run on a shared backlog and already present on the target branch. */
  const remoteMerged = new Set<string>();
  /** The files of every item from its first edit until its branch is merged or given up. */
  const claims = new Map<string, { touches: string[]; rewrites: string[]; changes: string[] }>();
  /** Merged, and not yet part of a commit that passed the complete suites. */
  const untested = new Map<string, Queued>();
  /** Conflicts per file, over the whole run. */
  const clashes: Record<string, number> = { ...past.clashes };
  const waits = new Set<string>();
  /** Every attempt that ended, in order; the bookkeeping has the first `state.booked`. */
  const settled: Settled[] = [];
  const areaOf = new Map<string, string>();
  /** Slugs of items this run took at any time. */
  const taken = new Set<string>();
  /** Findings by key: how often each was seen. A recurring one becomes one queued tooling item. */
  const sightings: Record<string, number> = { ...past.sightings };
  const proposed = [...past.proposed];
  const regressions = [...past.regressions];
  const rounds = { ...past.rounds };
  const busy: Record<Office, boolean> = { census: false, merge: false, close: false, chief: false };

  /** A merge that was taken out again does not count: the item has a later entry. */
  const of = (outcome: Outcome, among: readonly Settled[] = settled) => among.filter((entry) => entry.outcome === outcome && (outcome !== "merged" || settled.findLast((one) => one.slug === entry.slug) === entry));
  const landed = () => of("merged").map((entry) => entry.slug);
  const tell = (slug: string, change: Omit<Extract<Fact, { fact: "item" }>, "fact" | "slug">) => fact({ fact: "item", slug, ...change });
  const told = (item: Item, round: number) => ({ ...(item.area && { area: item.area }), backends: item.backends ?? usableNames, round, ...(item.continue_branch && { continued: true }) });
  const isTooling = (task: Task) => task.item.kind === "tooling";
  const isSplit = (task: Task) => task.item.slug.startsWith("split-");
  /** Those that need a place: whoever waits for a word of the lead gave up its own. */
  const placed = (tasks: Iterable<Task>) => [...tasks].filter((task) => !leads.waits(task.item.slug));
  const plain = (tasks: Iterable<Task>) => [...tasks].filter((task) => !isTooling(task)).length;
  const held = () => [...pool, ...ready, ...researching.values(), ...writing.values(), ...approving.values(), ...[...state.merging, ...mergeQueue, ...reconciling.values()].map((entry) => entry.task), ...[...parked.values()].map((entry) => entry.task)];
  /** Every gap the target branch no longer has. */
  const there = () => new Set([...of("merged").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]), ...remoteMerged]);

  /** What items set aside wait for and nobody brings, the one that holds up the most of them first. `known`: what is at work or ended. */
  const needed = (known: ReadonlySet<string>): Needed[] => {
    const here = there();
    const missing = new Set([...parked.values()].flatMap(({ on }) => on).filter((one) => one !== OWNER && !known.has(one) && !here.has(one)));
    return [...missing].map((slug) => ({ slug, by: depsGraph.allDependents(slug).filter((one) => parked.has(one)) })).sort((a, b) => b.by.length - a.by.length);
  };
  /** Items nobody has begun, because what they build on is not merged. */
  const skipped = () => [...parked].flatMap(([slug, { task, on }]) => (task.retry === undefined && !task.begun && !on.includes(OWNER) ? [{ slug, after: on }] : []));

  /** Where the items of an area stand, a line each: those at work, and the last that ended. */
  const standing = (area: string): string[] => {
    const its = (slug: string) => (areaOf.get(slug) ?? settings.fields[0]!.id) === area;
    const line = (state: string) => ({ item, retry }: Task) => `${item.slug}: ${state}${retry ? ` (attempt ${retry.attempt + 1}; the last one stopped at: ${retry.why})` : ""}: ${item.title}`;
    const ended = settled.filter(({ slug, outcome }, i) => outcome !== "in_progress" && its(slug) && settled.findLastIndex((one) => one.slug === slug) === i);
    return [
      ...pool.filter(({ item: { slug } }) => its(slug)).map(line("waits to be begun")),
      ...[...researching.values()].filter(({ item: { slug } }) => its(slug)).map(line("its order, theory or plan is being made")),
      ...ready.filter(({ item: { slug } }) => its(slug)).map(line("planned, waits for a place")),
      ...[...writing.values()].filter(({ item: { slug } }) => its(slug)).map(line("being written")),
      ...[...approving.values()].filter(({ item: { slug } }) => its(slug)).map(line("verified, waits for your word on its merge")),
      ...[...state.merging, ...mergeQueue, ...reconciling.values()].filter(({ task }) => its(task.item.slug)).map(({ task }) => line("approved, waits for its merge")(task)),
      ...[...parked].filter(([slug]) => its(slug)).map(([, { task, on }]) => line(`set aside until ${on.join(", ")}`)(task)),
      ...ended.slice(-20).map(({ slug, outcome, note }) => `${slug}: ${outcome}${outcome === "merged" ? "" : ` (${note.why ?? "no reason given"})`}`),
    ];
  };

  /** Enough is read and not yet written: more would be out of date before anybody comes to it. */
  const readAhead = () => plain([...ready.filter((task) => task.retry === undefined && !task.begun), ...[...researching.values()].filter(({ item: { slug } }) => leads.waits(slug, "plan"))]) >= settings.ahead;

  // Two items may edit one file: git merges it, and the merge step settles the rest. Only a rewrite needs the file alone.
  const conflict = (task: Task) => {
    // A branch that goes on has its edits already: waiting would spare no conflict.
    if (task.retry !== undefined || task.item.continue_branch) return undefined;
    // Waiting for a function spares a conflict while others use the place. With nobody there to use it, or where the chief puts the item first, settling the conflict is quicker.
    const last = state.first.includes(task.item.slug) || (pool.length === 0 ? !busy.census : readAhead());
    for (const [slug, other] of claims) {
      const path = slug === task.item.slug ? undefined : (gates.overlap(task.touches, other.rewrites) ?? gates.overlap(task.rewrites, other.touches) ?? (last ? undefined : task.changes?.find((one) => other.changes.includes(one))));
      if (path !== undefined) return { slug, path };
    }
    // A file that is to be split comes free for that only when nobody new starts on it.
    const split = ready.find((one) => one !== task && !resting(one) && isSplit(one) && gates.overlap(task.touches, one.rewrites) !== undefined);
    return split === undefined || isSplit(task) ? undefined : { slug: split.item.slug, path: gates.overlap(task.touches, split.rewrites)! };
  };
  /** How many items being written share a file with this one: the fewest go first. */
  const crowd = (task: Task) => [...claims].filter(([slug, other]) => slug !== task.item.slug && gates.overlap(task.touches, other.touches) !== undefined).length;

  /** Whether something is still to be done with it: then its branch and worktree stay. */
  const inHand = (slug: string) => held().some((task) => task.item.slug === slug);
  const inFlight = () => researching.size + writing.size + approving.size;
  const budgetLeft = () => maxCalls - calls.used;
  // What one item may still cost; a new one starts only when it and everything in flight can be paid for.
  // Its lead takes about one turn an item: one turn answers for several.
  const perItem = 7 + (reviewOn ? 1 : 0) + verifiers + optimizeRounds + usableNames.length;
  const affordable = () => budgetLeft() - inFlight() * perItem >= perItem + 5;

  // Work on something that was merged a moment ago starts from the target branch: the green commit may not have it yet.
  const base = (one: Item) => (state.greenAt === undefined || one.after?.length ? branch : `${branchPrefix}green`);

  const item = itemSteps({
    ...ground,
    settings,
    schemas,
    gates,
    ask: calls.step,
    briefs,
    lead: leads.ask,
    missing: (slugs: readonly string[]) => slugs.filter((slug) => !there().has(slug)),
    worker: (key: string) => journal.worker(key),
    handovers: (slug: string) => journal.handovers(slug),
    ...(trunk && { check: (worktree: string) => trunk.check(worktree) }),
    begun: (key: string) => journal.begun(key),
    prepareStep: async (key: string, worktree: string | undefined) => {
      if (worktree === undefined || journal.answer(key) !== undefined) return;
      const recorded = journal.stepBase(key);
      if (recorded !== undefined && journal.cutOff(key) && !journal.hasWorker(key)) {
        const cleaned = await repository.resetWorktree?.(worktree, recorded);
        if (cleaned) log(`${key}: reset dirty worktree to pre-step commit ${recorded.slice(0, 9)} before retry`);
      } else if (recorded === undefined) {
        const sha = await repository.worktreeHead?.(worktree);
        if (sha !== undefined) journal.write({ e: "step_base", key, head: sha });
      }
    },
    base,
    wouldConflict: (itemBranch: string) => repository.wouldConflict?.(branch, itemBranch) ?? Promise.resolve(undefined),
    clusterFor: (slug: string, taskClass: ResourceClass = "custom", backend?: string) =>
      settings.clusters.length > 1
        ? pareto.pickBestCluster(slug, taskClass, backend, settings.clusters, state.clusterLoad, state.clusterOf)
        : settings.clusters[0],
    resourceHint: (slug: string, taskClass: ResourceClass, backend?: string) =>
      settings.clusters.length === 0 && !settings.remoteOn ? "" : pareto.promptBlock(sizing(slug, taskClass, backend)),
    recordResources,
    log,
    low: () => budgetLeft() <= writing.size * 3,
    roundsOf: ({ slug }) => tuning.roundsOf(slug),
    advice: ({ slug }, label) => tuning.for(label, areaOf.get(slug) ?? settings.fields[0]!.id),
  });

  const running = new Set<Promise<void>>();
  const spawn = (work: Promise<void>) => {
    const task: Promise<void> = work
      .catch((error: unknown) => {
        state.broken ??= { error };
      })
      .finally(() => running.delete(task));
    running.add(task);
  };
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
  /** After the last census round the run winds down, unless it goes on with a shared backlog: what fails now waits for the next run. What an earlier part of this run left gets its attempt, and so does what other items wait for: they were picked too. */
  const resting = (task: Task) => !demand.shared && task.retry !== undefined && task.carried !== true && rounds.census >= maxWaves && !depsGraph.dependents(task.item.slug).some((slug) => parked.has(slug));

  /** A part of an area gets a lead of its own, with these items. */
  const addArea = ({ id, name, from, slugs }: NewArea): void => {
    enlist({ id, name });
    // The answers may name it from now on.
    Object.assign(schemas, schemasOf(areas, settings.chiefChange !== undefined));
    briefs.add({ id, name }, from);
    for (const task of held()) {
      const area = slugs.includes(task.item.slug) ? id : task.item.area;
      if (area === undefined || area === task.item.area) continue;
      task.item = { ...task.item, area };
      if (task.work !== undefined) task.work = { ...task.work, item: task.item };
      areaOf.set(task.item.slug, area);
      tell(task.item.slug, { area });
    }
    journal.write({ e: "area", id, name, from, slugs });
    fact({ fact: "areas", areas: [...areas] });
  };

  let rouse: () => void = () => undefined;
  /** Until something finishes, or somebody has the loop look again. */
  const next = (cancelled: Promise<never>): Promise<void> => Promise.race([...running, cancelled, new Promise<void>((resolve) => (rouse = resolve))]);
  /** Has the loop look again at what may start. */
  const wake = (): void => {
    spawn(Promise.resolve());
    rouse();
  };
  onFatal = (error: Error) => {
    state.halt = "fatal_env";
    state.fatalError ??= error.message;
    if (!fatalAbort.signal.aborted) fatalAbort.abort(error);
    wake();
  };

  return {
    state, deps, settings, past, journal, repository, signal, log, phase, fact, wait, onFatal, pareto,
    ground, schemas, chiefTalk, tuning, addArea, standing, branch, usable, usableNames, where, verifyFp,
    gates, places, calls, office, briefs, leads, trunk, item, demand,
    pool, ready, researching, writing, approving, mergeQueue, reconciling, breakers, knownRed, parked, depsGraph, remoteMerged, claims, untested, clashes, waits, deciding,
    settled, areaOf, taken, sightings, proposed, regressions, rounds, busy,
    of, landed, tell, told, isTooling, isSplit, plain, placed, held, there, needed, skipped, readAhead, conflict, crowd, resting, inHand, inFlight, affordable,
    running, spawn, withLedger, begin, next, wake,
  };
}
