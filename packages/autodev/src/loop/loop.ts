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
 *
 * Where the run was given the project's commands (`merge`), finished branches
 * go into the target branch at once after a quick check, and the complete
 * suites follow there (./trunk.ts). What breaks them is taken out again and
 * goes back to its author.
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
import { every } from "../pulse.js";
import { firstSize, nextSize, type Traffic, WINDOW_MIN } from "./throttle.js";
import type { Refused, Trunk } from "./trunk.js";
import { setUp } from "./setup.js";
import { itemSteps } from "./steps.js";
import { type Culprits, decided, type Deliver, type Done, type Item, type Message, type Outcome, OWNER, type Retry, type Settled, type Stage, type Task, type Verify, type Work } from "./types.js";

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
  /** The target branch, where the run was given the commands to merge by (./trunk.ts). */
  trunk?(names: { target: string; prefix: string }): Trunk;
  /** Model requests of the workers since the start: how many were served, how many got no answer. */
  traffic?(): Traffic;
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
/** Complete suites that fail on one commit without anybody being found who broke it, before they wait for the next merge. */
const RED_TRIES = 3;

interface Queued {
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

/** How long the steps under way may take when a run ends after them. */
const END_PATIENCE = 15 * 60_000;

/** What an attempt that ended says about its item. */
const stateOf = ({ outcome, note }: Settled): ItemState => (outcome !== "in_progress" ? outcome : note.waits_for !== undefined ? "parked" : "again");

export async function runLoop(steps: HostSteps, deps: LoopDeps): Promise<unknown> {
  const { signal, log, phase, fact } = steps;
  const { journal, repository } = deps;
  const settings = readSettings(deps.args, deps.molq, deps.checkout);
  const { agents, ahead, mergeBatch, maxWaves, cpuFirst, tooling, newItems, splitAfter, verified, areas, maxItemAttempts, stallWaves, maxFailWaves, deliver, branchPrefix, verifiers, reviewOn, optimizeRounds, auditSample } = settings;
  const maxCalls = Math.min(settings.maxAgents, deps.maxCalls ?? Infinity);
  const gates = gatesOf(settings);
  const schemas = schemasOf(areas);
  const past = journal.past();
  const places = new Places(deps.traffic === undefined ? agents : firstSize(agents));
  const calls = new Calls({ call: steps.call, places, journal, log, signal, wait: (ms) => deps.wait(ms, signal), queued: (slug, phase) => fact({ fact: "next", slug, phase }), first: (slug) => knownRed.has(slug) });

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
  /** Green, but an agent has to settle its merge first. */
  const reconciling = new Map<string, Queued>();
  /** Merged ones that broke the target branch, to be taken out of it. */
  const breakers: { entry: Queued; why: string; tests: string[] }[] = [];
  /** The tests that fail on the target branch because of a merge that could not be taken out, by item. */
  const knownRed = new Map<string, string[]>(Object.entries(past.broken).map(([slug, { tests }]) => [slug, tests]));
  /** Unfinished items that cannot go on before the slugs in `on` are merged, or before a person decides (OWNER). */
  const parked = new Map<string, { task: Task; on: string[] }>();
  /** The files of every item from its first edit until its branch is merged or given up. */
  const claims = new Map<string, { touches: string[]; rewrites: string[]; changes: string[] }>();
  /** Merged, and not yet part of a commit that passed the complete suites. */
  const untested = new Map<string, Queued>();
  /** Conflicts per file, over the whole run. */
  const clashes: Record<string, number> = { ...past.clashes };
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
  let dry: string | undefined = newItems ? undefined : "finished_begun";
  let halt: string | undefined;

  /** A merge that was taken out again does not count: the item has a later entry. */
  const of = (outcome: Outcome, among: readonly Settled[] = settled) => among.filter((entry) => entry.outcome === outcome && (outcome !== "merged" || settled.findLast((one) => one.slug === entry.slug) === entry));
  const landed = () => of("merged").map((entry) => entry.slug);
  const tell = (slug: string, change: Omit<Extract<Fact, { fact: "item" }>, "fact" | "slug">) => fact({ fact: "item", slug, ...change });
  const told = (item: Item, round: number) => ({ ...(item.area && { area: item.area }), backends: item.backends ?? usableNames, round, ...(item.continue_branch && { continued: true }) });
  const isTooling = (task: Task) => task.item.kind === "tooling";
  const isSplit = (task: Task) => task.item.slug.startsWith("split-");
  const plain = (tasks: Iterable<Task>) => [...tasks].filter((task) => !isTooling(task)).length;
  const held = () => [...pool, ...ready, ...researching.values(), ...writing.values(), ...[...merging, ...mergeQueue, ...reconciling.values()].map((entry) => entry.task), ...[...parked.values()].map((entry) => entry.task)];
  /** Every gap the target branch no longer has. */
  const there = () => new Set(of("merged").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]));

  // Two items may edit one file: git merges it, and the merge step settles the rest. Only a rewrite needs the file alone.
  const conflict = (task: Task) => {
    // A branch that goes on has its edits already: waiting would spare no conflict.
    if (task.retry !== undefined || task.item.continue_branch) return undefined;
    // Waiting for a function spares a conflict while others use the place. With nobody left to use it, settling the conflict is quicker.
    const last = dry !== undefined && pool.length === 0;
    for (const [slug, other] of claims) {
      const path = slug === task.item.slug ? undefined : (gates.overlap(task.touches, other.rewrites) ?? gates.overlap(task.rewrites, other.touches) ?? (last ? undefined : task.changes?.find((one) => other.changes.includes(one))));
      if (path !== undefined) return { slug, path };
    }
    // A file that is to be split comes free for that only when nobody new starts on it.
    const split = ready.find((one) => one !== task && isSplit(one) && gates.overlap(task.touches, one.rewrites) !== undefined);
    return split === undefined || isSplit(task) ? undefined : { slug: split.item.slug, path: gates.overlap(task.touches, split.rewrites)! };
  };
  /** How many items being written share a file with this one: the fewest go first. */
  const crowd = (task: Task) => [...claims].filter(([slug, other]) => slug !== task.item.slug && gates.overlap(task.touches, other.touches) !== undefined).length;

  /** Whether something is still to be done with it: then its branch and worktree stay. */
  const inHand = (slug: string) => held().some((task) => task.item.slug === slug);
  const inFlight = () => researching.size + writing.size;
  const budgetLeft = () => maxCalls - calls.used;
  // What one item may still cost; a new one starts only when it and everything in flight can be paid for.
  const perItem = 6 + (reviewOn ? 1 : 0) + verifiers + optimizeRounds + usableNames.length;
  const affordable = () => budgetLeft() - inFlight() * perItem >= perItem + 5;

  const trunk = settings.merge && deps.trunk?.({ target: branch, prefix: branchPrefix });
  /** What the suites know: the last commit they passed on, the last they ran on, and the target's newest. */
  let greenAt = await trunk?.green();
  let tested = greenAt;
  let head = await trunk?.head();
  let reds = 0;
  let testing = false;
  // Work on something that was merged a moment ago starts from the target branch: the green commit may not have it yet.
  const base = (one: Item) => (greenAt === undefined || one.after?.length ? branch : `${branchPrefix}green`);

  const item = itemSteps({ ...ground, settings, schemas, gates, ask: calls.step, ...(trunk && { check: (worktree: string) => trunk.check(worktree) }), begun: (key: string) => journal.begun(key), base, log, low: () => budgetLeft() <= writing.size * 3 });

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
    const { slug, area, after = [], ...rest } = task.item;
    const others = (task.item.backends ?? usableNames).filter((name) => name !== "cpu");
    // The CPU path is merged by itself, as soon as it is right; the other backends go on from there.
    const next: Item | undefined =
      cpuFirst && newItems && rest.kind === "capability" && !rest.continue_branch && others.length > 0 && (rest.backends ?? usableNames).includes("cpu") && !taken.has(`${slug}-${others.join("-")}`)
        ? { ...rest, slug: `${slug}-${others.join("-")}`, ...(area && { area }), kind: "backend", title: `${rest.title}: on ${others.join(" and ")}`, backends: others, closes: [], after: [slug] }
        : undefined;
    const one: Task = next === undefined ? task : { ...task, item: { ...task.item, backends: ["cpu"] } };
    taken.add(slug);
    if (area) areaOf.set(slug, area);
    journal.write({ e: "queued", item: one.item, round: task.round });
    tell(slug, { ...told(one.item, task.round), state: "queued" });
    const merged = there();
    const on = after.filter((other) => !merged.has(other));
    if (on.length > 0) {
      parked.set(slug, { task: one, on });
      tell(slug, { state: "parked", note: `after ${on.join(", ")}` });
    } else if (first) pool.unshift(one);
    else pool.push(one);
    if (next !== undefined) take({ ...task, item: next });
  }

  /** What the person says while the run is going: a decision an item waits for, or more work. */
  function receive(message: Message): string {
    if (message.kind === "add") {
      const known = message.items.filter(({ slug }) => taken.has(slug)).map(({ slug }) => slug);
      for (const one of message.items) if (!known.includes(one.slug)) take({ item: one, round: rounds.census, touches: [], rewrites: [] }, true);
      wake();
      return `${message.items.length - known.length} items added${known.length > 0 ? `; the run has already: ${known.join(", ")}` : ""}`;
    }
    const { slug, text } = message;
    const held = parked.get(slug);
    if (held === undefined || !held.on.includes(OWNER)) throw new Error(`${slug} waits for no decision; those that do: ${[...parked].filter(([, one]) => one.on.includes(OWNER)).map(([name]) => name).join(", ") || "none"}`);
    const retry = decided(held.task.retry!, text);
    parked.set(slug, { task: { ...held.task, retry, ...(held.task.work && { work: { ...held.task.work, retry } }) }, on: held.on.filter((one) => one !== OWNER) });
    journal.write({ e: "decided", slug, text });
    log(`${slug}: decided: ${text}`);
    unpark();
    wake();
    return `${slug} goes on`;
  }

  async function researchTask(task: Task): Promise<void> {
    const work = await item.research(task).catch((error: unknown): Work => {
      signal.throwIfAborted();
      return { item: task.item, required: [], research: null, crashed: firstLine(error) };
    });
    researching.delete(task.item.slug);
    if (work.research?.status !== "ok") return settle(task, work);
    const [restructured, changes] = [gates.claimOf(work.research.rewrites), gates.claimOf(work.research.changes)];
    // A plan that names what it changes in a file keeps others from that, not from the whole file; a split moves everything in it.
    const rewrites = restructured.filter((path) => isSplit(task) || !changes.some((one) => one.startsWith(`${path}#`)));
    ready.push({ ...task, work, touches: [...new Set([...gates.claimOf(work.research.touches), ...restructured])], rewrites, changes });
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
    const { research, impl, ports = [], verify, simplify, speed, earlier } = work;
    const failedPort = ports.find((port) => !green(port.result));
    if (work.crashed !== undefined) return `workflow error: ${work.crashed}`;
    if (research === null && !earlier) return "research failed";
    if (research !== null && research.status !== "ok") return `research blocked: ${research.plan}`;
    if (!impl || impl.status !== "green") return `implement: ${impl?.summary ?? "failed"}`;
    if (failedPort) return `port ${failedPort.backend}: ${failedPort.result?.summary ?? "failed"}`;
    if (work.fault !== undefined) return `${work.fault}${rounded(work)}`;
    const held = objection(work);
    if (held !== undefined) return held;
    if (!earlier && (!simplify || simplify.status !== "green" || gates.usedForbidden(simplify.test_commands))) return `simplify: ${simplify?.summary ?? "failed"}`;
    if (!verify) return "verify: failed";
    if (!speed?.ok) return `speed gate: ${speed?.note ?? "untimed"}`;
    return undefined;
  }

  /** The step that got no answer, when that is what ended the attempt; undefined when an answer did. */
  function silentStep(work: Work): string | undefined {
    const { crashed, research, impl, ports = [], verify, fault, simplify } = work;
    if (crashed !== undefined) return crashed;
    if (research === null) return "research";
    if (impl === null && research.status === "ok") return "implement";
    if (!green(impl)) return undefined;
    const port = ports.find(({ result }) => !green(result));
    if (port !== undefined) return port.result === null ? `port to ${port.backend}` : undefined;
    if (verify === null) return "verify";
    if (fault !== undefined || work.unresolved !== undefined) return undefined;
    return simplify === null ? "simplify" : undefined;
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
      return giveBack(task, work, why);
    }
    const hold = gates.holdReason(task.item, work.verify!, gates.evidenceVerdict(work.required, work.verify!, work.evidence ?? []));
    const done = doneOf(task, work, hold);
    log(`${slug}: green (${done.speed}${done.accuracy === "exact" ? "" : `; ${done.accuracy}`})`);
    if (hold !== undefined) return handOver(task, work, done);
    tell(slug, { state: "green", note: done.speed, ...judged(work) });
    // Settled and verified again: the count goes on, so that no item is settled for ever.
    mergeQueue.push({ task, work, done, ...(task.merges !== undefined && { settledTimes: task.merges }) });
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
    return { ...task, retry: next, silent: 0, carried: next.reverted === true, merges: undefined, work: { item: task.item, retry: next, required: work.required, research: work.research } };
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
  function giveBack(task: Task, work: Work, why: string, last = false, reverted = false, carried = reverted): void {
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
      // Its tests pass and only a review still objects: that is a person's to weigh, after every attempt.
      if (work.unresolved !== undefined && work.verify) return handOver(task, work, doneOf(task, work, reason));
      log(`${slug}: ${reason}`);
      return finish(task, work, "blocked", { why: reason, branch: kept });
    }
    const next = { ...onward(task, work, { branch: kept, why, attempt, ...(reverted && { reverted }) }), carried };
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
    tell(slug, { state: stateOf(entry), note: note.why ?? note.speed, asks: on?.includes(OWNER) ?? false, ...judged(work) });
    journal.write({ e: "settled", settled: entry, ...(retry !== undefined && { retry }), ...(on !== undefined && { on }) });
    if (outcome === "merged") unpark();
  }

  // ── Census: refill the pool ────────────────────────────────────────────────
  /** Items planned or being planned that could be written now. */
  const startable = () => ready.filter((task) => !isTooling(task) && !resting(task) && conflict(task) === undefined).length;
  const backlog = () => plain(pool) + plain(researching.values()) + startable();
  /** Items the run could take on now: every place, and some researched ahead, less what it has. */
  const room = () => places.size + ahead - plain(writing.values()) - backlog();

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
    const offered = gates.groupByCause(found.items.filter((one) => !known.has(one.slug) && !taken.has(one.slug) && (tooling || one.kind !== "tooling"))).map((one): Task => ({ item: one, round, touches: [], rewrites: [] }));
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
  function land({ task, work, done, mends }: Queued, round: number): void {
    log(`merged ${done.slug} (round ${round})`);
    finish(task, work, "merged", done);
    for (const one of [done.slug, ...(done.closes ?? [])]) knownRed.delete(one);
    landedSinceCensus = true;
    emptyCensus = 0;
    if (mends?.again !== undefined) giveBack(task, work, `its repair of ${branch} is merged and has not been reviewed: ${mends.again} Merge ${branch} into the branch, look at the repair as part of the item, and change only what is wrong.`, false, false, true);
  }

  // ── Merging by program, testing afterwards ─────────────────────────────────
  /** Those that may go in now, repairs of the target branch first: what failed on its own newest commit waits for another. */
  const mergeable = () => mergeQueue.filter((entry) => entry.notOn === undefined || entry.notOn !== head).sort((a, b) => Number(knownRed.has(b.done.slug)) - Number(knownRed.has(a.done.slug)));

  async function gatherRound(own: Trunk): Promise<void> {
    const round = begin("merge");
    phase("Deliver");
    const batch = mergeable().slice(0, mergeBatch);
    for (const entry of batch) mergeQueue.splice(mergeQueue.indexOf(entry), 1);
    merging = batch;
    try {
      // Taken out first: what goes in now is checked without them.
      while (breakers.length > 0) {
        await takeOut(own, breakers[0]!);
        breakers.shift();
      }
      await admit(own, batch, round);
    } finally {
      merging = [];
      busy.merge = false;
    }
  }

  /** Merge these and run the quick check once for all; when it fails, each half goes by itself. */
  async function admit(own: Trunk, batch: readonly Queued[], round: number): Promise<void> {
    if (batch.length === 0) return;
    const { merged, inside, refused } = await own.gather(batch.map(({ done }) => done.branch!));
    const byBranch = (name: string) => batch.find(({ done }) => done.branch === name)!;
    for (const name of inside) {
      const entry = byBranch(name);
      // Cut off between the merge and its record, or its author changed nothing after it was taken out.
      if (entry.task.retry?.reverted) giveBack(entry.task, entry.work, "it was taken out of the target branch, and nothing was changed since", false, true);
      else land(entry, round);
    }
    for (const one of refused) {
      count(one.standing);
      spawn(reconcile(byBranch(one.branch), one.files.length > 0 ? `git merge conflicts in ${one.files.join(", ")}.` : `git merge failed: ${one.output}.`));
    }
    const going = merged.map(({ branch: name, commit }) => ({ entry: byBranch(name), commit }));
    if (going.length === 0) return;
    const ran = going.every(({ entry }) => entry.unchecked) ? { ok: true, output: "" } : await own.check();
    signal.throwIfAborted();
    if (ran.ok) {
      if (await own.land()) {
        head = await own.head();
        for (const { entry, commit } of going) {
          const one = { ...entry, done: { ...entry.done, merge: commit } };
          untested.set(one.done.slug, one);
          land(one, round);
        }
      } else {
        log(`${branch} moved during the check: merged again`);
        head = await own.head();
        mergeQueue.unshift(...going.map(({ entry }) => entry));
      }
    } else if (going.length === 1) spawn(reconcile(going[0]!.entry, `merged into ${branch} at ${head?.slice(0, 9)}, the project's quick check fails: ${ran.output}`));
    else {
      log(`merge round ${round}: the quick check fails for ${going.map(({ entry }) => entry.done.slug).join(", ")} together: each half by itself`);
      const half = Math.ceil(going.length / 2);
      await admit(own, going.slice(0, half).map(({ entry }) => entry), round);
      await admit(own, going.slice(half).map(({ entry }) => entry), round);
    }
  }

  /** Files that conflict again and again hold everybody up: over the limit, splitting one becomes the next item. */
  function count(files: readonly string[]): void {
    if (files.length === 0) return;
    journal.write({ e: "clash", files: [...files] });
    for (const file of files) {
      clashes[file] = (clashes[file] ?? 0) + 1;
      const slug = `split-${file.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      if (!newItems || clashes[file] < splitAfter || taken.has(slug) || gates.claimOf([file]).length === 0) continue;
      log(`${file} was in conflict ${clashes[file]} times: it is split`);
      take({ item: { slug, kind: "refactor", title: `Split ${file} by what each part does`, rationale: `branches conflicted in it ${clashes[file]} times`, files: file, backends: ["cpu"], rounds: 1, acceptance: `${file} is several files, one per capability or responsibility, so that new work adds a file instead of editing this one; names, interfaces, results and speed unchanged; code is moved, not rewritten` }, round: rounds.census, touches: [], rewrites: [] }, true);
    }
  }

  /** One agent settles a merge in the item's own worktree, beside everything else, and says what has to be checked again. */
  async function reconcile(entry: Queued, found: string): Promise<void> {
    const { task, work, done } = entry;
    const { slug } = done;
    const times = (entry.settledTimes ?? 0) + 1;
    reconciling.set(slug, entry);
    tell(slug, { state: "green", note: `merge to settle: ${firstLine(found)}` });
    log(`${slug}: ${firstLine(found)}`);
    const at = head ?? "";
    const answer = times > MERGE_TRIES ? null : await item.reconcile(work, found, times, at);
    reconciling.delete(slug);
    if (answer === null) return giveBack(task, work, `merge failed ${times > MERGE_TRIES ? `${MERGE_TRIES} times` : "and nobody settled it"}: ${found}`);
    if (answer.elsewhere) {
      log(`${slug}: ${branch} fails without it as well: it waits for the next commit there`);
      return void mergeQueue.push({ ...entry, notOn: at });
    }
    if (answer.status !== "green") return giveBack(task, work, `merge failed: ${answer.summary}`);
    log(`${slug}: merge settled, to check again: ${answer.rerun} (${answer.why})`);
    if (answer.rerun !== "all" || entry.mends) return void mergeQueue.push({ ...entry, settledTimes: times, unchecked: answer.rerun === "nothing", notOn: undefined });
    const again: Task = { ...task, merges: times };
    writing.set(slug, again);
    tell(slug, { state: "writing", note: `verified again after a merge: ${answer.why}` });
    const checked = await item.checkAgain({ ...work, pass: undefined, fault: undefined, unresolved: undefined }, times).catch((error: unknown): Work => {
      signal.throwIfAborted();
      return { ...work, crashed: firstLine(error) };
    });
    writing.delete(slug);
    settle(again, checked);
  }

  /** Its merge broke the target branch and stays in: an agent repairs that at once, beside everything else, and the rest of the item waits. */
  async function mend(entry: Queued, reason: string, tests: readonly string[]): Promise<void> {
    const { task, work, done } = entry;
    writing.set(done.slug, task);
    tell(done.slug, { state: "writing", note: `repairs ${branch}: ${reason}` });
    const answer = await item.mend(work, reason, tests, done.merge!);
    writing.delete(done.slug);
    if (answer?.status !== "green") return giveBack(task, work, `it was merged and the complete suites failed on ${branch}: ${reason}. It is still in ${branch}: merge ${branch} into the branch and repair the fault there.${answer ? ` An agent tried: ${answer.summary}` : ""}`, false, true);
    log(`${done.slug}: ${branch} is repaired, to be merged first: ${answer.why}`);
    tell(done.slug, { state: "green", note: `repairs ${branch}` });
    mergeQueue.push({ task, work, done, mends: answer.rerun === "all" ? { again: `${answer.summary} (${answer.why})` } : {} });
  }

  /** The complete suites on the target branch's newest commit; merges go on meanwhile. */
  async function suiteRound(own: Trunk): Promise<void> {
    testing = true;
    const among = [...untested];
    const commit = await own.head();
    const before = Object.fromEntries(knownRed);
    const from = Date.now();
    const ran = await own.test(commit);
    signal.throwIfAborted();
    tested = commit;
    fact({ fact: "suite", commit, ok: ran.ok });
    log(`complete suites ${ran.ok ? "passed" : "FAILED"} at ${branch} ${commit.slice(0, 9)} after ${Math.round((Date.now() - from) / 60_000)} min${ran.ok ? `: ${among.length} more merges are proven` : `: ${firstLine(ran.output)}`}`);
    if (ran.ok) {
      greenAt = commit;
      reds = 0;
      testing = false;
      if (knownRed.size > 0) journal.write({ e: "mended" });
      knownRed.clear();
      for (const [slug, { done, task, work }] of among) {
        untested.delete(slug);
        // Now nobody needs its branch or its build any more.
        if (!inHand(slug)) owed.set(slug, { slug, branch: done.branch, worktree: work.impl?.worktree_path ?? task.retry?.worktree, merged: true });
      }
      return;
    }
    // When the branch moved during the test, what was repaired since is in no commit but the newer one.
    const known = (await own.head()) === commit ? Object.fromEntries(knownRed) : before;
    const fresh = ran.failing?.filter((name) => !Object.values(known).flat().includes(name));
    if (fresh?.length === 0) {
      log(`${branch} fails only what is known, broken by ${Object.keys(known).join(", ")}: nobody looks for it again`);
      testing = false;
      return;
    }
    const answer: Culprits | null = await office.culprits({ commit, green: greenAt, output: ran.output, failing: ran.failing ?? [], known, tree: await own.suiteTree(), merged: [...untested.values()].map(({ done }) => ({ slug: done.slug, merge: done.merge!, branch: done.branch! })) });
    log(`${branch} is red: ${answer?.summary ?? "nobody could say why"}`);
    const guilty = (answer?.culprits ?? []).filter(({ slug }) => untested.has(slug));
    for (const { slug, why: reason, tests } of guilty) breakers.push({ entry: untested.get(slug)!, why: reason, tests: (guilty.length === 1 ? fresh : fresh?.filter((name) => tests?.includes(name))) ?? [] });
    reds = guilty.length > 0 ? 0 : reds + 1;
    // Nobody broke it: the same commit once more, before it waits for the next merge.
    if (guilty.length === 0 && reds < RED_TRIES) tested = undefined;
    testing = false;
  }

  /** Take one merge out of the target branch, and give the item back to its author. */
  async function takeOut(own: Trunk, { entry, why: reason, tests }: (typeof breakers)[number]): Promise<void> {
    const { task, work, done } = entry;
    const stuck = (await own.revert(done.merge!))?.files.join(", ");
    const out = stuck === undefined && (await own.land());
    head = await own.head();
    untested.delete(done.slug);
    // It stays red until this item is repaired: nobody has to find that out again.
    if (!out && tests.length > 0) {
      knownRed.set(done.slug, tests);
      journal.write({ e: "broken", slug: done.slug, tests, why: reason });
    }
    log(out ? `${done.slug}: taken out of ${branch} again: ${reason}` : `${done.slug}: broke ${branch} and cannot be taken out${stuck ? ` (${stuck})` : ""}: repaired on top of it`);
    if (!out) return spawn(mend(entry, reason, tests));
    giveBack(task, work, `it was merged and the complete suites failed on ${branch}: ${reason}. Its merge was reverted by ${head.slice(0, 12)}. Merge ${branch} into the branch, then git revert ${head.slice(0, 12)} there to have its changes back (a later merge would leave them out), and repair the fault.`, false, true);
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
  const own = [`${branchPrefix}merge-queue`, `${branchPrefix}verification`, `${branchPrefix}suite`, `${branchPrefix}green`];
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
    if (trunk !== undefined) owed.set("suite", { slug: "suite", branch: own[2], merged: true });
    owed.set("verification", { slug: "verification", branch: own[1], unfinished: true });
    await finishItems("run", [branch, own[3]!]);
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
    const durable = next !== undefined && tooling && ![...pool, ...ready, ...researching.values(), ...writing.values()].some(isTooling) ? next : undefined;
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
    for (const { slug, outcome, note, worktree } of batch) if (outcome !== "in_progress" && !inHand(slug) && !untested.has(slug)) owed.set(slug, { slug, branch: note.branch, worktree, merged: outcome === "merged" && deliver === "merge" });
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
  const open = () => places.size - plain(writing.values()) - plain(researching.values());

  function dispatch(): void {
    if (failStreak >= maxFailWaves * Math.ceil(agents / 2)) halt ??= "fail_streak";
    // Agents die one after another whatever they work on: stop here, everything kept, instead of burning through the items.
    if (calls.silent >= Math.max(agents, 4) * 3) halt ??= "no_answers";
    if (trunk !== undefined) {
      if (!busy.merge && (mergeable().length > 0 || breakers.length > 0)) spawn(gatherRound(trunk));
      // Known to be red until those are out: testing it again would only find them again.
      if (!testing && breakers.length === 0 && head !== tested) {
        testing = true;
        spawn(suiteRound(trunk));
      }
    } else if (!busy.merge && mergeQueue.length > 0 && halt !== "no_answers") spawn(mergeRound());
    const quiet = inFlight() === 0 && !busy.merge && mergeQueue.length === 0 && reconciling.size === 0 && breakers.length === 0;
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
      claims.set(slug, { touches: task.touches, rewrites: task.rewrites, changes: task.changes ?? [] });
      writing.set(slug, task);
      tell(slug, { state: "writing", attempt: (task.retry?.attempt ?? 0) + 1, note: undefined });
      log(`writing ${slug}${task.retry ? ` (attempt ${task.retry.attempt + 1})` : ""}: ${plain(writing.values())}/${places.size} places taken`);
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
    if (one.kind === "tooling" && !tooling) {
      log(`${one.slug}: left out: this run takes no tooling`);
      continue;
    }
    if (!newItems && retry === undefined && done === 0 && one.continue_branch === undefined) {
      log(`${one.slug}: left for later: nobody has begun it`);
      tell(one.slug, { ...told(one, round), state: "later", note: "nobody has begun it, and new_items is off" });
      continue;
    }
    const task: Task = { item: one, round, touches: [], rewrites: [], carried: true, ...(retry !== undefined && { retry }), ...(done > 0 && { begun: true }) };
    const waitsOn = [...new Set([...on, ...(retry === undefined ? (one.after ?? []) : [])])];
    if (waitsOn.length > 0) parked.set(one.slug, { task, on: waitsOn });
    else pool.push(task);
    tell(one.slug, { state: waitsOn.length > 0 ? "parked" : "queued", attempt: (retry?.attempt ?? 0) + 1, note: retry?.why ?? (waitsOn.length > 0 ? `after ${waitsOn.join(", ")}` : undefined), asks: waitsOn.includes(OWNER) });
    taken.add(one.slug);
  }
  for (const { slug } of settled) taken.add(slug);
  // Merged by an earlier part of the run and not proven yet: it may still have to be taken out again.
  if (trunk !== undefined)
    for (const { slug, note, wave, worktree } of of("merged")) {
      if (note.merge === undefined || (greenAt !== undefined && (await repository.contains(greenAt, note.merge)))) continue;
      const its = past.taken[slug]?.item ?? { slug, title: slug, kind: "capability" as const, acceptance: "as its ledger entry says" };
      const kept = { ...its, continue_branch: note.branch ?? `${branchPrefix}${slug}` };
      untested.set(slug, { task: { item: kept, round: wave, touches: [], rewrites: [] }, work: { item: kept, required: its.backends ?? usableNames, research: null, impl: { status: "green", summary: "merged before", branch: kept.continue_branch, worktree_path: worktree }, earlier: true }, done: { ...(note as Done), slug } });
    }
  // Its repair was cut off, or had not begun.
  for (const [slug, { tests, why: reason }] of Object.entries(past.broken)) {
    const entry = untested.get(slug);
    if (entry !== undefined && !inHand(slug)) spawn(mend(entry, reason, tests));
  }
  unpark();
  if (past.calls > 0) log(`carrying on: ${landed().length} merged before, ${past.open.length} items go on where they were${past.open.length ? `: ${past.open.map((one) => one.item.slug).join(", ")}` : ""}`);

  /** Has the loop look again at what may start. */
  function wake(): void {
    spawn(Promise.resolve());
    rouse();
  }
  let rouse: () => void = () => undefined;
  steps.receive(receive);

  signal.addEventListener("abort", () => places.open(), { once: true });
  const end = async () => {
    log(`ending: ${places.size - places.free} steps are under way and finish first, none starts`);
    // One long step may not keep all other places empty: what it did stays in its worktree, and it is taken over there.
    const patience = new AbortController();
    const late = deps.wait(END_PATIENCE, AbortSignal.any([signal, patience.signal])).then(() => log(`ending: ${places.size - places.free} steps take too long and are taken over when the run is carried on`), () => undefined);
    await Promise.race([places.drain(), late]);
    patience.abort();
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
  // The run's own number of agents is a ceiling: when the model service cannot serve them all, fewer get more done.
  let seen = { ...(deps.traffic?.() ?? { served: 0, lost: 0 }), finished: calls.finished, last: 0 };
  let crowded: number | undefined;
  const steady = every(deps.traffic === undefined ? 0 : WINDOW_MIN, async () => {
    const now = deps.traffic!();
    const window = { served: now.served - seen.served, lost: now.lost - seen.lost, finished: calls.finished - seen.finished };
    const size = nextSize({ size: places.size, limit: agents, ...window, finishedBefore: seen.last, ...(crowded !== undefined && { crowded }) });
    seen = { ...now, finished: calls.finished, last: window.finished };
    if (size === places.size) return;
    if (size < places.size) crowded = places.size;
    log(`agents at once: ${places.size} → ${size} of at most ${agents} (${window.lost} of ${window.lost + window.served} model requests got no answer in ${WINDOW_MIN} min, ${window.finished} steps finished)`);
    places.resize(size);
    wake();
  });
  try {
    for (;;) {
      signal.throwIfAborted();
      if (broken !== undefined) throw broken.error;
      dispatch();
      if (running.size === 0) break;
      await Promise.race([...running, cancelled, new Promise<void>((resolve) => (rouse = resolve))]);
    }
  } catch (error) {
    // Cancelled: whoever carries this run on must not meet its agents still at work.
    if (signal.aborted) await Promise.allSettled(running);
    throw error;
  } finally {
    steady();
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
