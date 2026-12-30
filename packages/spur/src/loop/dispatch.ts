/** Fills every free place: called whenever something finished. */
import type { Census } from "./census.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Merging } from "./merging.js";
import type { Run } from "./run.js";
import type { Task } from "./types.js";

/** Items that ended, before the bookkeeping goes over them while others are at work. */
const CLOSE_AT = 4;

export interface Rounds {
  census: Census;
  merging: Merging;
  /** Merges by an agent, where the run was not given the project's commands. */
  mergeRound(): Promise<void>;
  closeRound(look: boolean, last: boolean): Promise<void>;
}

export function dispatcher(run: Run, { researchTask, writeTask, undecided, decide }: Lifecycle, { census: { censusRound, more, backlog, room }, merging: { mergeable, gatherRound, suiteRound }, mergeRound, closeRound }: Rounds) {
  const { state, deps, settings, gates, places, calls, trunk, log, fact, tell, busy, spawn, pool, ready, researching, writing, mergeQueue, reconciling, breakers, knownRed, parked, depsGraph, claims, waits, settled, rounds, isTooling, plain, placed, resting, conflict, crowd, there, readAhead, inFlight, affordable, wait, wake } = run;
  const { agents, ahead, mergeBatch, maxFailWaves, maxWaves, clusters, localOn } = settings;

  /** Bounded recovery watcher when all remote compute clusters are temporarily closed/unreachable. */
  async function waitForRemote(): Promise<void> {
    state.remoteWait = true;
    log(`remote compute clusters (${clusters.join(", ")}) are unavailable: waiting for recovery before halting`);
    try {
      const POLL_MS = 30_000;
      const MAX_WAIT_MS = 30 * 60_000;
      for (let waited = 0; waited < MAX_WAIT_MS; waited += POLL_MS) {
        if (state.halt !== undefined || state.draining) return;
        await wait(POLL_MS);
        const snapshot = await deps.clusterLoad?.().catch(() => undefined);
        if (snapshot !== undefined) {
          state.clusterLoad.clear();
          for (const [name, info] of Object.entries(snapshot)) state.clusterLoad.set(name, info);
          if (clusters.some((name) => state.clusterLoad.get(name)?.open !== false)) {
            log("remote compute cluster recovered: resuming dispatch");
            return;
          }
        }
      }
      if (state.halt === undefined && !state.draining) {
        state.halt = "remote_down";
        log(`remote compute clusters (${clusters.join(", ")}) stayed unavailable for 30 min: halting run`);
      }
    } finally {
      state.remoteWait = false;
      wake();
    }
  }

  /** Places no item holds. Merges, censuses and bookkeeping keep none: they go first when one frees. */
  const open = () => places.size - plain(placed([...writing.values(), ...researching.values()]));
  /** Whether another item may be read: those whose order or plan is with the lead will want a place again. */
  const openToRead = () => open() > 0 && plain(researching.values()) < places.size;

  function dispatch(): void {
    if (state.failStreak >= maxFailWaves * Math.ceil(agents / 2)) state.halt ??= "fail_streak";
    // Agents die one after another whatever they work on: stop here, everything kept, instead of burning through the items.
    if (calls.silent >= Math.max(agents, 4) * 3) state.halt ??= "no_answers";
    if (state.halt === "fatal_env") return;
    if (state.paused) return;
    if (trunk !== undefined) {
      if (!busy.merge && state.refusal?.due !== false && !state.gaveUp && !state.draining && (mergeable().length > 0 || breakers.length > 0)) spawn(gatherRound(trunk));
      // Known to be red until those are out: testing it again would only find them again.
      if (!state.testing && !state.draining && breakers.length === 0 && state.head !== state.tested) {
        state.testing = true;
        spawn(suiteRound(trunk));
      }
    } else if (!busy.merge && !state.draining && mergeQueue.length > 0 && state.halt !== "no_answers") spawn(mergeRound());
    const readyMerges = trunk !== undefined ? mergeable().length : mergeQueue.length;
    const quiet = inFlight() === 0 && !busy.merge && reconciling.size === 0 && (state.gaveUp || (readyMerges === 0 && breakers.length === 0));
    if (!busy.close && !state.draining && state.halt !== "no_answers" && settled.length > state.booked && (quiet || settled.length - state.booked >= Math.max(Math.ceil(agents / 6), CLOSE_AT))) spawn(closeRound(quiet, quiet && (state.dry !== undefined || !more())));
    // Stop dispatching new work when halted, gracefully draining, or under merge-refusal backpressure.
    if (state.halt !== undefined || state.draining || state.paused || state.refusal?.due === false) return;
    const itemStarted = (task: Task) => task.retry !== undefined || task.begun === true || Boolean(task.item.continue_branch);
    // Only what is held back is left, and nothing goes on that could wake the chief to let it go: it begins.
    const queued = [...ready, ...pool];
    if (state.holdNew && inFlight() === 0 && !busy.chief && queued.length > 0 && !queued.some(itemStarted)) {
      state.holdNew = false;
      log("nothing that was begun is left: new items begin again");
    }
    const onlyStarted = state.stopPolicy === "after_items" || state.holdNew;
    // What cannot go on by itself is decided by an agent; nobody else is asked.
    for (const slug of undecided()) {
      if (onlyStarted && !itemStarted(parked.get(slug)!.task)) continue;
      if (!affordable()) break;
      spawn(decide(slug));
    }
    // Dynamic downstream backpressure: throttle brand-new work when mergeable queue is saturated, trunk is red, or all remote clusters are down.
    const mergePressure = readyMerges + reconciling.size >= Math.max(mergeBatch * 2, 4);
    const redPressure = knownRed.size > 0;
    const remoteDown = !localOn && clusters.length > 0 && state.clusterLoad.size > 0 && clusters.every((name) => state.clusterLoad.get(name)?.open === false);
    if (remoteDown && !state.remoteWait && inFlight() === 0 && (ready.length > 0 || pool.length > 0 || (state.dry === undefined && more()))) {
      spawn(waitForRemote());
      return;
    }
    const freshCap = mergePressure || redPressure ? Math.max(1, Math.floor(places.size / 2)) : places.size;
    let short = false;

    // Writing first: critical-path prerequisites unblocking parked items, then unfinished branches, then the area with the fewest at work, then the items that share the fewest files with those being written.
    const doneNow = there();
    /** What the chief put first goes before what others wait for. */
    const depScore = (task: Task) => (state.first.includes(task.item.slug) ? 1000 : 0) + depsGraph.priority(task.item.slug, doneNow);
    const byCrowd = ready
      .map((task) => ({ task, priority: depScore(task), order: crowd(task) }))
      .sort((a, b) => b.priority - a.priority || a.order - b.order)
      .map((entry) => entry.task);
    const goesOn = (task: Task) => task.retry !== undefined || task.begun === true || depScore(task) > 0;
    for (const task of [
      ...byCrowd.filter(goesOn),
      ...gates.evenly(
        byCrowd.filter((one) => !goesOn(one)),
        writing.values(),
        state.shares,
      ),
    ]) {
      const { slug } = task.item;
      if (resting(task)) {
        claims.delete(slug);
        continue;
      }
      if (onlyStarted && !itemStarted(task)) continue;
      if (remoteDown) continue;
      const missingDeps = depsGraph.unresolved(slug, doneNow);
      if (missingDeps.length > 0) {
        ready.splice(ready.indexOf(task), 1);
        parked.set(slug, { task, on: missingDeps });
        tell(slug, { state: "parked", note: `after ${missingDeps.join(", ")}` });
        continue;
      }
      if (isTooling(task) ? [...writing.values()].some(isTooling) : open() <= 0) continue;
      if (!goesOn(task) && !isTooling(task) && plain(writing.values()) >= freshCap) continue;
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

    // Research takes the places writing leaves, until `research_ahead` items are read and not written: code changes, and a plan gets old.
    // Pause brand-new research under merge queue saturation or when all remote compute clusters are down.
    if (!mergePressure && !remoteDown) {
      const highPriority = pool.filter((one) => one.item.continue_branch || goesOn(one)).sort((a, b) => depScore(b) - depScore(a));
      for (const task of [
        ...highPriority,
        ...gates.evenly(
          pool.filter((one) => !(one.item.continue_branch || goesOn(one))),
          [...writing.values(), ...ready, ...researching.values()],
          state.shares,
        ),
      ]) {
        if (onlyStarted && !itemStarted(task)) continue;
        if (!isTooling(task) && !openToRead()) continue;
        if (!isTooling(task) && !task.item.continue_branch && !goesOn(task) && readAhead()) continue;
        const missingDeps = depsGraph.unresolved(task.item.slug, doneNow);
        if (missingDeps.length > 0) {
          pool.splice(pool.indexOf(task), 1);
          parked.set(task.item.slug, { task, on: missingDeps });
          tell(task.item.slug, { state: "parked", note: `after ${missingDeps.join(", ")}` });
          continue;
        }
        if (redPressure && !goesOn(task) && !isTooling(task) && plain(writing.values()) + plain(researching.values()) >= freshCap) continue;
        if (!affordable()) {
          short = true;
          break;
        }
        pool.splice(pool.indexOf(task), 1);
        researching.set(task.item.slug, task);
        spawn(researchTask(task));
      }
    }
    if (short && inFlight() === 0) {
      state.halt = "budget";
      return;
    }

    // Census: when the pool runs low, or the last one could not fill it in one answer, and something changed since.
    const idle = quiet && inFlight() === 0 && settled.length === state.booked && !busy.close;
    const low = backlog() < ahead || (state.lastFull && room() >= Math.ceil(agents / 4));
    const changed = rounds.census === 0 || state.lastFull || (state.lastFresh > 0 && state.settledSinceCensus > 0) || state.landedSinceCensus || idle;
    if (state.dry === undefined && !busy.census && !mergePressure && !remoteDown && more() && low && changed) {
      if (!affordable()) {
        if (inFlight() === 0) state.halt = "budget";
        return;
      }
      spawn(censusRound());
    }
  }

  return dispatch;
}
