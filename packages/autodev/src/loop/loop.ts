/**
 * The autodev loop: which item gets the next free place, and what becomes of
 * it when its steps are done. It runs in this process and asks one agent at a
 * time through `call`; every judgement (what the gap is, what the oracle does,
 * whether a number is within tolerance) is an agent's, returned through a
 * schema and then gated here.
 *
 * An item moves pool → ready → writing → merge queue → merged, or to a person,
 * to the ledger as blocked, or back to ready on its kept branch. Only this
 * module moves it, so no two agents ever take the same one. `dispatch` runs
 * whenever something finished and fills every free place: there are no waves.
 */
import type { MolqClient } from "@tack/compute";
import type { HostSteps } from "../core/engine.js";
import type { Fact, ItemState } from "../facts.js";
import { Calls, firstLine, PATIENCE } from "./calls.js";
import { gates as gatesOf, green } from "./gates.js";
import type { Repository } from "./git.js";
import type { Journal, Office } from "./journal.js";
import { office as officeOf } from "./office.js";
import { Places } from "./places.js";
import { schemas as schemasOf } from "./schemas.js";
import { type Args, readSettings } from "./settings.js";
import type { Ended, Finisher } from "./finish.js";
import { setUp } from "./setup.js";
import { itemSteps } from "./steps.js";
import { type Deliver, type Done, type Item, type Outcome, OWNER, type Retry, type Settled, type Stage, type Task, type Verify, type Work } from "./types.js";

export interface LoopDeps {
  /** How a worker calls molq here, and where its jobs go by default. */
  molq?: MolqClient;
  args?: Args;
  journal: Journal;
  repository: Repository;
  /** The checkout's name, for the work directories of a run without a target. */
  checkout?: string;
  /** Removes what items that ended left on disk. */
  finisher?: Finisher;
  /** A ceiling on agent calls set by the deployment, under the run's own. */
  maxCalls?: number;
  /** Waits; rejects when `signal` aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

/** What one census can describe well in one answer; a full one is followed by the next at once. */
const CENSUS_ITEMS = 40;
/** Merge rounds that may go wrong in a row, before the branches are merged one at a time to find the one that breaks them. */
const MERGE_TRIES = 3;
/** Attempts at one item that may end because a step got no answer, before it is left for a person. */
const SILENT_ATTEMPTS = 4;

interface Queued {
  task: Task;
  work: Work;
  done: Done;
  /** Rounds that called it merged while the target branch does not hold it. */
  doubted?: number;
}

/** What an attempt that ended says about its item. */
const stateOf = ({ outcome, note }: Settled): ItemState => (outcome !== "in_progress" ? outcome : note.waits_for !== undefined ? "parked" : "again");

export async function runLoop(steps: HostSteps, deps: LoopDeps): Promise<unknown> {
  const { signal, log, phase, fact } = steps;
  const { journal, repository } = deps;
  const settings = readSettings(deps.args, deps.molq, deps.checkout);
  const { agents, ahead, mergeBatch, maxWaves, verified, areas, maxItemAttempts, stallWaves, maxFailWaves, deliver, branchPrefix, verifiers, reviewOn, optimizeRounds, auditSample } = settings;
  const maxCalls = Math.min(settings.maxAgents, deps.maxCalls ?? Infinity);
  const gates = gatesOf(settings);
  const schemas = schemasOf(areas);
  const past = journal.past();
  const places = new Places(agents);
  const calls = new Calls({ call: steps.call, places, journal, log, signal, wait: (ms) => deps.wait(ms, signal), queued: (slug, phase) => fact({ fact: "next", slug, phase }) });

  const ground = await setUp({ settings, schemas, gates, ask: calls.step, phase, log });
  if (ground.stopped !== undefined) return ground.stopped;
  const { branch, usable, usableNames, where, verifier, proven, skillPath } = ground;
  fact({ fact: "setup", backends: usable.map((b) => ({ name: b.name, where: where(b) })), areas, ...(maxWaves !== Infinity && { maxRounds: maxWaves }) });
  const office = officeOf({ settings, schemas, ground, serve: calls.serve });

  // ── What the run knows ─────────────────────────────────────────────────────
  // Found by a census, not yet read; read, waiting for a place; and at work.
  const pool: Task[] = [];
  const ready: Task[] = [];
  const researching = new Map<string, Task>();
  const writing = new Map<string, Task>();
  const mergeQueue: Queued[] = [];
  /** What the merge round under way took from the queue. */
  let merging: readonly Queued[] = [];
  /** Unfinished items that cannot go on before the slugs in `on` are merged, or before a person decides (OWNER). */
  const parked = new Map<string, { task: Task; on: string[] }>();
  /** The files of every item from its first edit until its branch is merged or given up. */
  const claims = new Map<string, { touches: string[]; rewrites: string[] }>();
  const waits = new Set<string>();
  /** Every attempt that ended, in order; the bookkeeping has the first `booked`. */
  const settled: Settled[] = [];
  let booked = 0;
  const areaOf = new Map<string, string>();
  /** Slugs of items this run took at any time. */
  const taken = new Set<string>();
  /** Findings by key: how often each was seen. A recurring one becomes one queued tooling item. */
  const sightings: Record<string, number> = { ...past.sightings };
  const proposed = [...past.proposed];
  const regressions = [...past.regressions];
  const rounds = { ...past.rounds };
  const busy: Record<Office, boolean> = { census: false, merge: false, close: false };
  let lastGaps = past.gaps;
  let lastFresh = past.open.length;
  let lastFull = false;
  let settledSinceCensus = 0;
  /** A merge may free what the ledger holds back until then; so may whatever happened before the run was carried on. */
  let landedSinceCensus = past.rounds.census > 0;
  let emptyCensus = 0;
  let failStreak = 0;
  let mergesLost = 0;
  /** Set once: no further census (`dry`), or no further item at all (`halt`). */
  let dry: string | undefined;
  let halt: string | undefined;

  const of = (outcome: Outcome, among: readonly Settled[] = settled) => among.filter((entry) => entry.outcome === outcome);
  const landed = () => of("merged").map((entry) => entry.slug);
  const tell = (slug: string, change: Omit<Extract<Fact, { fact: "item" }>, "fact" | "slug">) => fact({ fact: "item", slug, ...change });
  const told = (item: Item, round: number) => ({ ...(item.area && { area: item.area }), backends: item.backends ?? usableNames, round, ...(item.continue_branch && { continued: true }) });
  const isTooling = (task: Task) => task.item.kind === "tooling";
  const plain = (tasks: Iterable<Task>) => [...tasks].filter((task) => !isTooling(task)).length;
  const held = () => [...pool, ...ready, ...researching.values(), ...writing.values(), ...[...merging, ...mergeQueue].map((entry) => entry.task), ...[...parked.values()].map((entry) => entry.task)];
  /** Every gap the target branch no longer has. */
  const there = () => new Set(of("merged").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]));

  // Two items may edit one file: git merges it, and the merge step settles the rest. Only a rewrite needs the file alone.
  const conflict = (task: Task) => {
    // A branch that goes on has its edits already: waiting would spare no conflict.
    if (task.retry !== undefined || task.item.continue_branch) return undefined;
    for (const [slug, other] of claims) {
      const path = slug === task.item.slug ? undefined : (gates.overlap(task.touches, other.rewrites) ?? gates.overlap(task.rewrites, other.touches));
      if (path !== undefined) return { slug, path };
    }
    return undefined;
  };
  /** How many items being written share a file with this one: the fewest go first. */
  const crowd = (task: Task) => [...claims].filter(([slug, other]) => slug !== task.item.slug && gates.overlap(task.touches, other.touches) !== undefined).length;

  const inFlight = () => researching.size + writing.size;
  const budgetLeft = () => maxCalls - calls.used;
  // What one item may still cost; a new one starts only when it and everything in flight can be paid for.
  const perItem = 6 + (reviewOn ? 1 : 0) + verifiers + optimizeRounds + usableNames.length;
  const affordable = () => budgetLeft() - inFlight() * perItem >= perItem + 5;

  const item = itemSteps({ ...ground, settings, schemas, gates, ask: calls.step, log, low: () => budgetLeft() <= writing.size * 3 });

  const running = new Set<Promise<void>>();
  let broken: { error: unknown } | undefined;
  const spawn = (work: Promise<void>) => {
    const task: Promise<void> = work
      .catch((error: unknown) => {
        broken ??= { error };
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

  // ── One item ───────────────────────────────────────────────────────────────
  function take(task: Task, first = false): void {
    if (first) pool.unshift(task);
    else pool.push(task);
    taken.add(task.item.slug);
    if (task.item.area) areaOf.set(task.item.slug, task.item.area);
    journal.write({ e: "queued", item: task.item, round: task.round });
    tell(task.item.slug, { ...told(task.item, task.round), state: "queued" });
  }

  async function researchTask(task: Task): Promise<void> {
    const work = await item.research(task).catch((error: unknown): Work => {
      signal.throwIfAborted();
      return { item: task.item, required: [], research: null, crashed: firstLine(error) };
    });
    researching.delete(task.item.slug);
    if (work.research?.status !== "ok") return settle(task, work);
    const rewrites = gates.claimOf(work.research.rewrites);
    ready.push({ ...task, work, touches: [...new Set([...gates.claimOf(work.research.touches), ...rewrites])], rewrites });
  }

  async function writeTask(task: Task): Promise<void> {
    let work: Work = { ...task.work!, pass: { at: -1 } };
    try {
      for (const step of item.write) {
        work = await step(work);
        await followDiff(task, work);
      }
    } catch (error) {
      signal.throwIfAborted();
      work = { ...work, crashed: firstLine(error) };
    }
    writing.delete(task.item.slug);
    settle(task, work);
  }

  /** The plan said which files an item edits; its branch says which it did. */
  async function followDiff(task: Task, work: Work): Promise<void> {
    const mine = claims.get(task.item.slug);
    if (mine === undefined || !work.impl?.branch) return;
    const changed = gates.claimOf(await repository.changed(branch, work.impl.branch));
    mine.touches = [...new Set([...mine.touches, ...changed])];
    task.touches = mine.touches;
  }

  const rounded = ({ repairs = 0 }: Work) => (repairs > 0 ? ` (after ${repairs} repair round${repairs === 1 ? "" : "s"})` : "");
  /** What a review still holds against a branch whose tests pass, or undefined. */
  const objection = (work: Work): string | undefined => (work.unresolved === undefined ? undefined : `review: ${work.unresolved.map((problem) => `[${problem.kind}] ${problem.title} (${problem.where})`).join("; ")}${rounded(work)}`);

  /** Why an attempt is not green, or undefined. */
  function failure(work: Work): string | undefined {
    const { research, impl, ports = [], verify, simplify, speed, confirm } = work;
    const failedPort = ports.find((port) => !green(port.result));
    if (work.crashed !== undefined) return `workflow error: ${work.crashed}`;
    if (research === null) return "research failed";
    if (research.status !== "ok") return `research blocked: ${research.plan}`;
    if (!impl || impl.status !== "green") return `implement: ${impl?.summary ?? "failed"}`;
    if (failedPort) return `port ${failedPort.backend}: ${failedPort.result?.summary ?? "failed"}`;
    if (work.fault !== undefined) return `${work.fault}${rounded(work)}`;
    if (!verify) return "verify: failed";
    const held = objection(work);
    if (held !== undefined) return held;
    if (!simplify || simplify.status !== "green" || gates.usedForbidden(simplify.test_commands)) return `simplify: ${simplify?.summary ?? "failed"}`;
    if (!speed?.ok) return `speed gate: ${speed?.note ?? "untimed"}`;
    if (confirm !== undefined && confirm?.status !== "green") return `confirm: ${confirm?.summary ?? "failed"}${work.spent ? rounded(work) : ""}`;
    return undefined;
  }

  /** The step that got no answer, when that is what ended the attempt; undefined when an answer did. */
  function silentStep(work: Work): string | undefined {
    const { crashed, research, impl, ports = [], verify, fault, simplify, confirm } = work;
    if (crashed !== undefined) return crashed;
    if (research === null) return "research";
    if (impl === null && research.status === "ok") return "implement";
    if (!green(impl)) return undefined;
    const port = ports.find(({ result }) => !green(result));
    if (port !== undefined) return port.result === null ? `port to ${port.backend}` : undefined;
    if (verify === null) return "verify";
    if (fault !== undefined || work.unresolved !== undefined) return undefined;
    if (simplify === null) return "simplify";
    return confirm === null ? "confirm" : undefined;
  }

  /** Judge what an item's steps returned: merge queue, a person, another attempt on its kept branch, or blocked. */
  function settle(task: Task, work: Work): void {
    const { slug } = task.item;
    const why = failure(work);
    if (why !== undefined) {
      const on = waitsFor(task, work);
      if (on.length > 0) return park(task, work, why, on);
      const step = silentStep(work);
      if (step !== undefined) return again(task, work, step);
      // Every round it was given is used: tried once more it would only use them again.
      if (work.spent && work.unresolved !== undefined) return handOver(task, work, doneOf(task, work, why));
      return giveBack(task, work, why, work.spent);
    }
    const hold = gates.holdReason(task.item, work.verify!, gates.evidenceVerdict(work.required, work.verify!, work.evidence ?? []));
    const done = doneOf(task, work, hold);
    log(`${slug}: green (${done.speed}${done.accuracy === "exact" ? "" : `; ${done.accuracy}`})`);
    if (hold !== undefined) return handOver(task, work, done);
    tell(slug, { state: "green", note: done.speed, ...judged(work) });
    mergeQueue.push({ task, work, done });
  }

  const judged = ({ speed }: Work) => ({ ...(speed?.speeds && { speeds: speed.speeds }), ...(speed?.needs && { needs: speed.needs }) });

  /** What the merge step and the ledger are told about it; with `why`, a person decides. */
  function doneOf(task: Task, work: Work, why?: string): Done {
    return {
      ...(why !== undefined && { why }),
      closes: task.item.closes ?? [],
      repairs: work.repairs,
      evidence: (work.evidence ?? work.verify!.evidence ?? []).map((entry) => entry.path).filter(Boolean),
      slug: task.item.slug,
      kind: task.item.kind,
      branch: work.impl!.branch,
      worktree: work.impl!.worktree_path,
      backends: work.required,
      speed: work.speed?.note ?? "not judged",
      accuracy: gates.accuracyVerdict(work.required, work.verify!).note || "exact",
      optimize: (work.rounds ?? []).map((round) => round.note),
    };
  }

  /** As a PR it still goes to the merge step, which opens it as a draft; else it is a person's from here on. */
  function handOver(task: Task, work: Work, done: Done): void {
    log(`handed over ${done.slug}: ${done.why}`);
    if (deliver === "pr") {
      tell(done.slug, { state: "green", note: done.why, ...judged(work) });
      mergeQueue.push({ task, work, done });
    } else finish(task, work, "handed_over", done);
  }

  /** What must be merged or decided before another attempt can change anything. */
  function waitsFor(task: Task, work: Work): string[] {
    if (!work.impl?.branch) return [];
    const merged = there();
    const slow = work.speed?.ok === false ? (work.waits ?? []) : [];
    const named = [work.impl, ...(work.ports ?? []).map((port) => port.result), work.verify].flatMap((step) => (green(step) ? [] : ((step as Stage | Verify | null)?.waits_for ?? []))).concat(slow);
    return [...new Set(named)].filter((slug) => slug !== task.item.slug && !merged.has(slug));
  }

  /** The item with what it needs to go on: its kept branch, and why it stopped. */
  function onward(task: Task, work: Work, retry: Omit<Retry, "worktree">): Task & { retry: Retry } {
    const worktree = work.impl?.worktree_path ?? task.retry?.worktree;
    const next: Retry = { ...retry, ...(worktree !== undefined && { worktree }) };
    return { ...task, retry: next, silent: 0, carried: false, work: { item: task.item, retry: next, required: work.required, research: work.research } };
  }

  /** Set an item aside until what it waits for is merged. It was no attempt, and it keeps no file from the item it waits for. */
  function park(task: Task, work: Work, why: string, on: string[]): void {
    const { slug } = task.item;
    const kept = work.impl!.branch!;
    const next = onward(task, work, { branch: kept, why, attempt: task.retry?.attempt ?? 0, waited: (task.retry?.waited ?? 0) + 1 });
    parked.set(slug, { task: next, on });
    log(`${slug}: set aside until ${on.join(", ")}: ${why}`);
    finish(task, work, "in_progress", { why, branch: kept, waits_for: on }, next.retry, on);
    claims.delete(slug);
  }

  /** Take up the items that waited only for what is merged now. */
  function unpark(): void {
    const merged = there();
    for (const [slug, { task, on }] of parked) {
      if (on.some((one) => !merged.has(one))) continue;
      parked.delete(slug);
      if (task.work === undefined) pool.push(task);
      else ready.unshift(task);
      tell(slug, { state: "queued", note: undefined });
      log(`${slug}: goes on${on.length > 0 ? `, ${on.join(", ")} merged` : ""}`);
    }
  }

  /** A step got no answer. That costs the item no attempt: its finished steps are kept, and it goes on at this one. */
  function again(task: Task, work: Work, step: string): void {
    const silent = (task.silent ?? 0) + 1;
    if (silent >= SILENT_ATTEMPTS && calls.silent < Math.max(agents, 4)) return giveBack(task, work, `no agent answered at ${step}, ${silent} times`, true);
    log(`${task.item.slug}: no answer at ${step}; it goes on there`);
    claims.delete(task.item.slug);
    tell(task.item.slug, { state: "queued", note: `no answer at ${step}` });
    const next = { ...task, silent, begun: true };
    if (work.research === null) pool.push(next);
    else ready.push(next);
  }

  /** An item that did not make it: once more on its kept branch, or blocked. */
  function giveBack(task: Task, work: Work, why: string, last = false): void {
    const { slug } = task.item;
    // Nothing of its research is here: it is read again and goes on from its branch.
    if (work.earlier) {
      log(`${slug}: worked on again: ${why}`);
      return take({ ...task, item: { ...task.item, continue_why: why } }, true);
    }
    const attempt = (task.retry?.attempt ?? 0) + 1;
    const kept = work.impl?.branch ?? task.retry?.branch ?? task.item.continue_branch ?? null;
    const researched = work.research?.status === "ok";
    // Work left on a kept branch is unfinished, not blocked: it goes on, up to max_item_attempts.
    if (last || kept === null || !researched || attempt >= maxItemAttempts) {
      const reason = kept !== null && researched && attempt > 1 ? `${why} (gave up after ${attempt} attempts)` : why;
      log(`${slug}: ${reason}`);
      return finish(task, work, "blocked", { why: reason, branch: kept });
    }
    const next = onward(task, work, { branch: kept, why, attempt });
    log(`${slug}: continues next (attempt ${attempt}/${maxItemAttempts}): ${why}`);
    ready.unshift(next);
    finish(task, work, "in_progress", { why, branch: kept, attempt }, next.retry);
  }

  function finish(task: Task, work: Work, outcome: Outcome, note: Settled["note"], retry?: Retry, on?: string[]): void {
    const { slug } = task.item;
    // A branch that goes on still holds its edits, so its files stay taken.
    if (retry === undefined) claims.delete(slug);
    settledSinceCensus += 1;
    failStreak = outcome === "blocked" ? failStreak + 1 : 0;
    const entry: Settled = {
      slug,
      outcome,
      wave: task.round,
      note,
      fault: work.fault,
      repairs: work.repairs,
      research: work.research?.status,
      implement: work.impl?.summary,
      verify: work.verify?.summary,
      rounds: work.rounds?.map((round) => round.note),
      follow_ups: work.followUps ?? work.faults,
      worktree: work.impl?.worktree_path,
    };
    settled.push(entry);
    tell(slug, { state: stateOf(entry), note: note.why ?? note.speed, ...judged(work) });
    journal.write({ e: "settled", settled: entry, ...(retry !== undefined && { retry }), ...(on !== undefined && { on }) });
    if (outcome === "merged") unpark();
  }

  // ── Census: refill the pool ────────────────────────────────────────────────
  /** Items planned or being planned that could be written now. */
  const startable = () => ready.filter((task) => !isTooling(task) && !resting(task) && conflict(task) === undefined).length;
  const backlog = () => plain(pool) + plain(researching.values()) + startable();
  /** Items the run could take on now: every place, and some researched ahead, less what it has. */
  const room = () => agents + ahead - plain(writing.values()) - backlog();

  async function censusRound(): Promise<void> {
    const round = begin("census");
    fact({ fact: "census", round });
    settledSinceCensus = 0;
    landedSinceCensus = false;
    const wanted = Math.min(Math.max(room(), 1), CENSUS_ITEMS);
    let known = new Set<string>();
    const ask = () => {
      phase("Census");
      const mine = held();
      known = new Set([...settled.filter((entry) => entry.outcome !== "in_progress").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]), ...mine.flatMap((task) => [task.item.slug, ...(task.item.closes ?? [])]), ...proposed]);
      const rewritten = new Set([...claims.values()].flatMap((claim) => claim.rewrites));
      const merged = landed();
      const level = areas.map(({ id, name }) => `${id} (${name}): ${mine.filter((task) => task.item.area === id).length} now, ${merged.filter((slug) => areaOf.get(slug) === id).length} merged`).join("; ");
      return office.census({ round, wanted, known: [...known], mine, parked: [...parked].map(([slug, { on }]) => [slug, on] as const), taken: [...rewritten], level });
    };
    const found = await calls.insist(() => withLedger(ask));
    busy.census = false;
    if (found === null) {
      log(`census w${round}: census failed (gaps ${lastGaps}, taking none)`);
      dry = "census_failed";
      return;
    }
    lastGaps = found.gaps_remaining;
    // A retried or newly queued item may have changed hands while the census ran; the slug decides.
    const offered = gates.groupByCause(found.items.filter((one) => !known.has(one.slug) && !taken.has(one.slug))).map((one): Task => ({ item: one, round, touches: [], rewrites: [] }));
    const kept = offered.filter((task) => task.item.continue_branch);
    const fresh = [
      ...kept,
      ...gates.evenly(
        offered.filter((task) => !task.item.continue_branch),
        [...held(), ...kept],
      ),
    ].slice(0, wanted);
    lastFresh = fresh.length;
    lastFull = fresh.length >= wanted;
    for (const task of fresh) {
      take(task);
      log(`queued ${task.item.slug}: area ${task.item.area ?? "-"}, backends ${(task.item.backends ?? usableNames).join("+")}`);
    }
    journal.write({ e: "census", round, gaps: lastGaps });
    log(`census w${round}: ${found.summary} (gaps ${lastGaps}, taking ${fresh.map((task) => task.item.slug).join(", ") || "none"})`);
    if (fresh.length > 0) emptyCensus = 0;
    else {
      emptyCensus += 1;
      if (lastGaps === 0) dry = "no_gaps";
      else if (emptyCensus >= stallWaves) dry = "census_stalled";
    }
  }

  // ── Merge queue: one round at a time, all branches that are green by then ──
  /** Whether the target branch has this branch; undefined where git cannot say, and for PRs, which merge later. */
  const holds = async ({ branch: own }: Done) => (deliver === "merge" && own ? repository.contains(branch, own) : undefined);
  function land({ task, work, done }: Queued, round: number): void {
    log(`merged ${done.slug} (round ${round})`);
    finish(task, work, "merged", done);
    landedSinceCensus = true;
    emptyCensus = 0;
  }

  async function mergeRound(): Promise<void> {
    const round = begin("merge");
    phase("Deliver");
    const batch: Queued[] = [];
    merging = mergeQueue.splice(0, mergesLost >= MERGE_TRIES ? 1 : mergeBatch);
    for (const entry of merging) {
      // Cut off between the merge and its record: there is nothing left to do for this one.
      if (entry.task.begun && entry.done.why === undefined && (await holds(entry.done))) land(entry, round);
      else batch.push(entry);
    }
    merging = batch;
    if (batch.length === 0) {
      busy.merge = false;
      return;
    }
    const greens = batch.filter((entry) => entry.done.why === undefined);
    const answer = await office.deliver({ round, greens: greens.map((entry) => entry.done), held: batch.filter((entry) => entry.done.why !== undefined).map((entry) => entry.done) });
    if (answer?.prs?.length) log(`PRs: ${answer.prs.join(" ")}`);
    merging = [];
    mergesLost = answer === null ? mergesLost + 1 : 0;
    // No answer says nothing about the branches: they are still verified, so only the merge is tried again. Only one that
    // breaks its merge alone, again and again, while other agents answer, goes back to its author.
    const breaks = answer === null && batch.length === 1 && mergesLost >= 2 * MERGE_TRIES && calls.silent < mergesLost;
    const lost = answer === null && !breaks;
    // The target branch says what landed, also when the step died after the merge; the step's word counts where git cannot tell.
    const arrived = new Map(await Promise.all(greens.map(async ({ done }) => [done.slug, await holds(done)] as const)));
    for (const entry of batch) {
      const { task, work, done } = entry;
      const { slug } = done;
      const reported = answer?.merged.includes(slug) ?? false;
      const inside = arrived.get(slug);
      if (done.why === undefined && (inside ?? reported)) land(entry, round);
      else if (lost) mergeQueue.push(entry);
      else if (done.why !== undefined) finish(task, work, "handed_over", done);
      else if (reported && done.why === undefined && (entry.doubted ?? 0) + 1 < MERGE_TRIES) {
        log(`deliver-w${round} calls ${slug} merged, but ${branch} does not hold ${done.branch}: it is merged again`);
        mergeQueue.push({ ...entry, doubted: (entry.doubted ?? 0) + 1 });
      } else giveBack(task, work, `${deliver === "merge" ? "merge" : "PR"} failed: ${why(answer, slug)}`);
    }
    if (lost && mergesLost >= PATIENCE) halt ??= "no_answers";
    else if (lost && mergeQueue.length > 0) {
      log(`deliver-w${round} gave no answer: what it left out goes back to the merge queue`);
      await calls.rest(mergesLost);
    }
    if (breaks) mergesLost = 0;
    busy.merge = false;
  }
  const why = (answer: Deliver | null, slug: string) => (answer === null ? "the merge step died" : (answer.reasons?.find((reason) => reason.slug === slug)?.why ?? answer.summary));

  // ── The last stage: what ended items left on disk goes ─────────────────────
  /** Items that ended and still have something to remove. */
  const owed = new Map<string, Ended>();
  /** The branches the run itself works on. */
  const own = [`${branchPrefix}merge-queue`, `${branchPrefix}verification`];
  let unswept: { slug: string; why: string }[] = [];

  async function finishItems(when: string, keep: readonly string[] = [branch, ...own]): Promise<void> {
    const working = held().map((task) => task.item.slug);
    const items = [...owed.values()].filter((one) => one.unfinished || !working.includes(one.slug));
    if (items.length === 0 || deps.finisher === undefined) return;
    phase("Finish");
    const others = working.filter((slug) => !items.some((one) => one.slug === slug));
    const { done, left } = await deps.finisher.finish({ items, others, keep, root: settings.workRoot, target: branch, evidenceRoot: settings.evidenceRoot, clusters: settings.clusters });
    // What is left is tried again with the next items, and once more at the end.
    for (const { slug } of items) if (!left.some((one) => one.slug === slug)) owed.delete(slug);
    unswept = left;
    log(`finish ${when}: ${items.length} items, removed ${done.join(", ") || "their work directories"}${left.length > 0 ? `; still there: ${left.map(({ slug, why }) => `${slug} (${why})`).join("; ")}` : ""}`);
  }

  /** The run is over: its own worktrees and builds go as well, and those of unfinished items, whose branches stay. */
  async function finishRun(before: ReadonlySet<string>): Promise<void> {
    if (deps.finisher === undefined) return;
    for (const { item: one, retry } of held()) if (!owed.has(one.slug)) owed.set(one.slug, { slug: one.slug, branch: retry?.branch ?? one.continue_branch, worktree: retry?.worktree, unfinished: true });
    if (deliver === "merge") owed.set("merge-queue", { slug: "merge-queue", branch: own[0], merged: true });
    owed.set("verification", { slug: "verification", branch: own[1], unfinished: true });
    await finishItems("run", [branch]);
    const { removed, left } = await deps.finisher.sweep(before, settings.intermediates);
    if (removed.length > 0) log(`finish run: removed from the checkout ${removed.join(", ")}`);
    if (left.length > 0) log(`finish run: new in the checkout and left there: ${left.join(", ")}`);
  }

  // ── Bookkeeping: retro, last stage, ledger, for whatever finished meanwhile ───
  async function closeRound(): Promise<void> {
    const round = begin("close");
    const batch = settled.slice(booked);
    const [from, upto] = [booked, settled.length];
    booked = upto;
    const merged = of("merged", batch);
    const mergedSlugs = merged.map((entry) => entry.slug);
    const handed = of("handed_over", batch).map((entry) => entry.note);
    const followUps = [...merged, ...of("handed_over", batch)].flatMap((entry) => (entry.follow_ups ?? []).map((one) => ({ from: entry.slug, ...one })));

    const retro = await withLedger(() => {
      phase("Retro");
      return office.retro({ round, batch, merged: mergedSlugs, held: handed, proposed });
    });
    for (const finding of retro?.findings ?? []) sightings[finding.key] = Math.max((sightings[finding.key] ?? 0) + 1, finding.count ?? 1);
    const next = gates.durableItem(retro, sightings, [...proposed, ...landed()]);
    // One tooling item at a time, beside the work the goal asks for.
    const durable = next !== undefined && ![...pool, ...ready, ...researching.values(), ...writing.values()].some(isTooling) ? next : undefined;
    if (durable !== undefined) {
      proposed.push(durable.slug);
      // Winding down, it only goes to the ledger, for the next run.
      if (dry === undefined && rounds.census < maxWaves) take({ item: durable, round: rounds.census, touches: [], rewrites: [] }, true);
      log(`retro w${round}: ${durable.shared_cause} recurs, ${durable.slug} queued`);
    }
    const stray = (retro?.map_files ?? []).filter((file) => !file.startsWith(`${verifier?.skill_dir}/`));
    if (stray.length > 0) log(`retro w${round}: map upkeep touched files outside the skill, review ${branchPrefix}verification: ${stray.join(", ")}`);
    regressions.push(...(retro?.regressions ?? []));

    // An item that goes on keeps its worktree and its build; everything else goes, now that Retro has looked at it.
    for (const { slug, outcome, note, worktree } of batch) if (outcome !== "in_progress" && !writing.has(slug)) owed.set(slug, { slug, branch: note.branch, worktree, merged: outcome === "merged" && deliver === "merge" });
    const record = () =>
      withLedger(() => {
        phase("Ledger");
        return office.ledger({ round, merged, blocked: of("blocked", batch), again: of("in_progress", batch), held: handed, followUps, durable });
      });
    const [written] = await Promise.all([calls.insist(record), finishItems(`w${round}`)]);
    if (written !== null) journal.write({ e: "closed", upto, sightings, proposed, regressions });
    else {
      // The next run reads the ledger: what is not in it is written when this one is carried on.
      log(`ledger w${round}: not written, ${upto - from} results wait`);
      booked = from;
      halt ??= "no_answers";
    }
    busy.close = false;
  }

  // ── Dispatch: called whenever something finished ───────────────────────────
  /** After the last census round the run winds down: what fails now waits for the next run. What an earlier part of this run left gets its attempt. */
  const resting = (task: Task) => task.retry !== undefined && task.carried !== true && rounds.census >= maxWaves;
  /** Places no item holds. Merges, censuses and bookkeeping keep none: they go first when one frees. */
  const open = () => agents - plain(writing.values()) - plain(researching.values());

  function dispatch(): void {
    if (failStreak >= maxFailWaves * Math.ceil(agents / 2)) halt ??= "fail_streak";
    // Agents die one after another whatever they work on: stop here, everything kept, instead of burning through the items.
    if (calls.silent >= Math.max(agents, 4) * 3) halt ??= "no_answers";
    if (!busy.merge && mergeQueue.length > 0 && halt !== "no_answers") spawn(mergeRound());
    const quiet = inFlight() === 0 && !busy.merge && mergeQueue.length === 0;
    if (!busy.close && halt !== "no_answers" && settled.length > booked && (quiet || settled.length - booked >= Math.ceil(agents / 6))) spawn(closeRound());
    if (halt !== undefined) return;
    let short = false;

    // Writing first: unfinished branches, then the area with the fewest at work, then the items that share the fewest files with those being written.
    const byCrowd = ready
      .map((task) => ({ task, order: crowd(task) }))
      .sort((a, b) => a.order - b.order)
      .map((entry) => entry.task);
    const goesOn = (task: Task) => task.retry !== undefined || task.begun === true;
    for (const task of [
      ...byCrowd.filter(goesOn),
      ...gates.evenly(
        byCrowd.filter((one) => !goesOn(one)),
        writing.values(),
      ),
    ]) {
      const { slug } = task.item;
      if (resting(task)) {
        claims.delete(slug);
        continue;
      }
      if (isTooling(task) ? [...writing.values()].some(isTooling) : open() <= 0) continue;
      const clash = conflict(task);
      if (clash !== undefined) {
        if (!waits.has(slug)) {
          log(`waiting ${slug}: ${clash.slug} is changing ${clash.path}`);
          fact({ fact: "waiting", slug, path: clash.path });
        }
        waits.add(slug);
        continue;
      }
      if (!affordable()) {
        short = true;
        break;
      }
      waits.delete(slug);
      ready.splice(ready.indexOf(task), 1);
      claims.set(slug, { touches: task.touches, rewrites: task.rewrites });
      writing.set(slug, task);
      tell(slug, { state: "writing", attempt: (task.retry?.attempt ?? 0) + 1, note: undefined });
      log(`writing ${slug}${task.retry ? ` (attempt ${task.retry.attempt + 1})` : ""}: ${plain(writing.values())}/${agents} places taken`);
      spawn(writeTask(task));
    }

    // Research takes every place writing leaves: an item that is read is written next, so this never runs far ahead.
    for (const task of [
      ...pool.filter((one) => one.item.continue_branch || goesOn(one)),
      ...gates.evenly(
        pool.filter((one) => !(one.item.continue_branch || goesOn(one))),
        [...writing.values(), ...ready, ...researching.values()],
      ),
    ]) {
      if (!isTooling(task) && open() <= 0) continue;
      if (!affordable()) {
        short = true;
        break;
      }
      pool.splice(pool.indexOf(task), 1);
      researching.set(task.item.slug, task);
      spawn(researchTask(task));
    }
    if (short && inFlight() === 0) {
      halt = "budget";
      return;
    }

    // Census: when the pool runs low, or the last one could not fill it in one answer, and something changed since.
    const idle = quiet && inFlight() === 0 && settled.length === booked && !busy.close;
    const low = backlog() < ahead || (lastFull && room() >= Math.ceil(agents / 4));
    const changed = rounds.census === 0 || lastFull || (lastFresh > 0 && settledSinceCensus > 0) || landedSinceCensus || idle;
    if (dry === undefined && !busy.census && rounds.census < maxWaves && low && changed) {
      if (!affordable()) {
        if (inFlight() === 0) halt = "budget";
        return;
      }
      spawn(censusRound());
    }
  }

  // ── Carry on where an earlier part of this run was cut off ─────────────────
  settled.push(...past.settled);
  booked = past.closed;
  if (rounds.census > 0) fact({ fact: "census", round: rounds.census });
  for (const [slug, { item: one, round }] of Object.entries(past.taken)) {
    if (one.area) areaOf.set(slug, one.area);
    tell(slug, { ...told(one, round), state: "queued" });
  }
  for (const entry of settled) tell(entry.slug, { state: stateOf(entry), note: entry.note.why ?? entry.note.speed, earlier: true });
  // Verified by an earlier run and not merged: straight to the merge queue, unless this run has worked on it again since.
  const over = new Set(settled.filter((entry) => entry.outcome !== "in_progress").map((entry) => entry.slug));
  const reopened = new Set(past.open.filter((one) => one.retry !== undefined || one.item.continue_why !== undefined || one.steps > 0).map((one) => one.item.slug));
  const early = verified.filter(({ slug }) => !over.has(slug) && !reopened.has(slug));
  for (const one of early) {
    const kept = one.branch ?? `${branchPrefix}${one.slug}`;
    const its: Item = {
      slug: one.slug,
      title: one.title ?? one.slug,
      kind: one.kind ?? "capability",
      acceptance: "as its ledger entry says",
      closes: one.closes ?? [],
      ...(one.area && { area: String(one.area) }),
      ...(one.backends && { backends: one.backends }),
      continue_branch: kept,
    };
    const required = its.backends ?? usableNames;
    taken.add(its.slug);
    if (its.area) areaOf.set(its.slug, its.area);
    if (!past.open.some((other) => other.item.slug === its.slug)) journal.write({ e: "queued", item: its, round: 0 });
    tell(its.slug, { ...told(its, 0), state: "green", note: one.note ?? "verified in an earlier run" });
    mergeQueue.push({
      task: { item: its, round: 0, touches: [], rewrites: [], begun: true },
      work: { item: its, required, research: null, impl: { status: "green", summary: "verified in an earlier run", branch: kept, worktree_path: one.worktree }, earlier: true },
      done: {
        slug: its.slug,
        kind: its.kind,
        branch: kept,
        worktree: one.worktree,
        verified_commit: one.commit,
        backends: required,
        closes: its.closes ?? [],
        repairs: 0,
        evidence: [],
        speed: one.note ?? "timed in an earlier run",
        accuracy: "verified in an earlier run",
        optimize: [],
      },
    });
  }
  if (early.length > 0) log(`verified in an earlier run, to be merged first: ${early.map((one) => one.slug).join(", ")}`);
  for (const { item: one, round, retry, on = [], steps: done } of past.open.filter((open) => !early.some(({ slug }) => slug === open.item.slug))) {
    const task: Task = { item: one, round, touches: [], rewrites: [], carried: true, ...(retry !== undefined && { retry }), ...(done > 0 && { begun: true }) };
    if (on.length > 0) parked.set(one.slug, { task, on });
    else pool.push(task);
    if (on.length === 0) tell(one.slug, { state: "queued", attempt: (retry?.attempt ?? 0) + 1, note: retry?.why });
    taken.add(one.slug);
  }
  for (const { slug } of settled) taken.add(slug);
  unpark();
  if (past.calls > 0) log(`carrying on: ${landed().length} merged before, ${past.open.length} items go on where they were${past.open.length ? `: ${past.open.map((one) => one.item.slug).join(", ")}` : ""}`);

  signal.addEventListener("abort", () => places.open(), { once: true });
  const end = async () => {
    log(`ending: ${agents - places.free} steps are under way and finish first, none starts`);
    await places.drain();
    // What the last answers lead to (a journal line, a look at the repository) takes a moment.
    await deps.wait(5_000, signal);
    steps.cancel("ended after its steps");
  };
  const onEnding = () => void end().catch(() => undefined);
  if (steps.ending.aborted) onEnding();
  else steps.ending.addEventListener("abort", onEnding, { once: true });

  const before = (await deps.finisher?.untracked()) ?? new Set<string>();
  const cancelled = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
  });
  cancelled.catch(() => undefined);
  try {
    for (;;) {
      signal.throwIfAborted();
      if (broken !== undefined) throw broken.error;
      dispatch();
      if (running.size === 0) break;
      await Promise.race([...running, cancelled]);
    }
  } catch (error) {
    // Cancelled: whoever carries this run on must not meet its agents still at work.
    if (signal.aborted) await Promise.allSettled(running);
    throw error;
  }

  await finishRun(before);
  return {
    status: halt ?? dry ?? "max_waves",
    target: settings.target,
    branch,
    deliver,
    backends: usable.map((b) => ({ name: b.name, where: where(b) })),
    compute: ground.remote.length > 0 ? { cluster: settings.compute.cluster } : null,
    waves: rounds.census,
    merge_rounds: rounds.merge,
    landed: landed(),
    handed_over: of("handed_over").map(({ slug, wave, note }) => ({ slug, wave, branch: note.branch, why: note.why, closes: note.closes, evidence: note.evidence })),
    blocked: of("blocked").map(({ slug, wave, note }) => ({ slug, wave, why: note.why, branch: note.branch })),
    unfinished: [...ready, ...pool, ...mergeQueue.map((entry) => entry.task), ...[...parked.values()].map((entry) => entry.task)].map((task) => ({
      slug: task.item.slug,
      branch: task.retry?.branch ?? null,
      attempt: task.retry?.attempt ?? 0,
      why: task.retry?.why ?? (task.work === undefined ? "not started" : "researched, not started"),
    })),
    gaps_remaining: lastGaps,
    // For a person to read after the fact: the landed items that needed most repair first, then the newest.
    audit: of("merged")
      .map(({ slug, wave, note }) => ({ slug, wave, branch: note.branch, closes: note.closes, repairs: note.repairs ?? 0, evidence: note.evidence, speed: note.speed }))
      .sort((a, b) => b.repairs - a.repairs || b.wave - a.wave)
      .slice(0, auditSample),
    verifier: { status: proven ? "proven" : skillPath ? "draft" : "missing", skill: verifier?.skill_dir ?? "", branch: verifier?.branch ?? "" },
    proposed,
    regressions,
    agents_used: calls.used,
    /** What the last stage could not remove, and why. */
    left_on_disk: unswept,
    ledger: settings.ledger,
  };
}
