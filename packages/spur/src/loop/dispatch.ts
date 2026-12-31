/** Fills every free place: called whenever something finished. */
import type { Census } from "./census.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Merging } from "./merging.js";
import { look } from "./throttle.js";
import type { Run } from "./run.js";
import type { Task } from "./types.js";

/** Items that ended, before the bookkeeping goes over them while others are at work. */
const CLOSE_AT = 4;
/** How often the clusters are looked at while none takes a job, and for how long at most. */
const REMOTE_POLL = 30_000;
const REMOTE_PATIENCE = 30 * 60_000;
/** Its work goes on: it is no new item. */
const begun = ({ retry, begun: before, item }: Task): boolean => retry !== undefined || before === true || Boolean(item.continue_branch);

export interface Rounds {
  census: Census;
  merging: Merging;
  /** Merges by an agent, where the run was not given the project's commands. */
  mergeRound(): Promise<void>;
  closeRound(look: boolean, last: boolean): Promise<void>;
}

export function dispatcher(run: Run, { setAside, writeTask, undecided, decide }: Lifecycle, { census: { censusRound, more, backlog, room }, merging: { joinable, landable, joinRound, landRound, suiteRound }, mergeRound, closeRound }: Rounds) {
  const { state, settings, gates, places, calls, trunk, log, fact, tell, busy, spawn, pool, writing, mergeQueue, reconciling, breakers, knownRed, parked, depsGraph, claims, waits, settled, rounds, isTooling, plain, placed, resting, conflict, crowd, there, inFlight, affordable, wait, wake } = run;
  const { agents, ahead, mergeBatch, maxFailWaves, maxWaves, clusters, localOn } = settings;

  let remoteWait = false;
  const remoteDown = () => !localOn && clusters.length > 0 && clusters.every((name) => state.clusterLoad.get(name)?.open === false);
  /** All clusters are closed or out of reach: looks again for a while before the run stops for it. */
  async function waitForRemote(): Promise<void> {
    remoteWait = true;
    log(`remote compute clusters (${clusters.join(", ")}) are unavailable: waiting for recovery before halting`);
    try {
      for (let waited = 0; waited < REMOTE_PATIENCE; waited += REMOTE_POLL) {
        await wait(REMOTE_POLL);
        if (state.halt !== undefined || state.draining) return;
        await look(run);
        if (!remoteDown()) return log("remote compute cluster recovered: resuming dispatch");
      }
      state.halt = "remote_down";
      log(`remote compute clusters (${clusters.join(", ")}) stayed unavailable for 30 min: halting run`);
    } finally {
      remoteWait = false;
      wake();
    }
  }

  /** Places no item holds. Merges, censuses and bookkeeping keep none: they go first when one frees. */
  const open = () => places.size - plain(placed(writing.values()));

  function dispatch(): void {
    if (state.failStreak >= maxFailWaves * Math.ceil(agents / 2)) state.halt ??= "fail_streak";
    // Agents die one after another whatever they work on: stop here, everything kept, instead of burning through the items.
    if (calls.silent >= Math.max(agents, 4) * 3) state.halt ??= "no_answers";
    if (state.halt === "fatal_env" || state.paused || state.draining) return;
    if (trunk !== undefined) {
      if (!state.joining && !state.gaveUp && joinable()) spawn(joinRound(trunk));
      if (!busy.merge && !state.joining && state.refusal?.due !== false && !state.gaveUp && landable()) spawn(landRound(trunk));
      // Known to be red until those are out: testing it again would only find them again.
      if (!state.testing && breakers.length === 0 && state.head !== state.tested) {
        state.testing = true;
        spawn(suiteRound(trunk));
      }
    } else if (!busy.merge && mergeQueue.length > 0 && state.halt !== "no_answers") spawn(mergeRound());
    const ready = mergeQueue.length;
    const quiet = inFlight() === 0 && !busy.merge && !state.joining && reconciling.size === 0 && (state.gaveUp || (ready === 0 && breakers.length === 0));
    if (!busy.close && state.halt !== "no_answers" && settled.length > state.booked && (quiet || settled.length - state.booked >= Math.max(Math.ceil(agents / 6), CLOSE_AT))) spawn(closeRound(quiet, quiet && (state.dry !== undefined || !more())));
    if (state.halt !== undefined || state.refusal?.due === false) return;
    // Only what is held back is left, and nothing goes on that could wake the chief to let it go: it begins.
    if (state.holdNew && inFlight() === 0 && !busy.chief && pool.length > 0 && !pool.some(begun)) {
      state.holdNew = false;
      log("nothing that was begun is left: new items begin again");
    }
    const onlyStarted = state.stopPolicy === "after_items" || state.holdNew;
    // What cannot go on by itself is decided by an agent; nobody else is asked.
    for (const slug of undecided()) {
      if (onlyStarted && !begun(parked.get(slug)!.task)) continue;
      if (!affordable()) break;
      spawn(decide(slug));
    }
    // New items wait while finished ones pile up before the merge, go on at half the places while the target branch is red, and not at all without a machine.
    const piled = ready + reconciling.size >= Math.max(mergeBatch * 2, 4);
    const down = remoteDown();
    if (down && !remoteWait && inFlight() === 0 && (pool.length > 0 || (state.dry === undefined && more()))) return spawn(waitForRemote());
    const freshCap = knownRed.size > 0 ? Math.max(1, Math.floor(places.size / 2)) : places.size;
    let short = false;

    // First what parked items wait for, then unfinished branches, then the area with the fewest at work, then the items that share the fewest files with those being written.
    const doneNow = there();
    // What the chief put first goes before what others wait for.
    const score = new Map(pool.map((task) => [task, (state.first.includes(task.item.slug) ? 1000 : 0) + depsGraph.priority(task.item.slug, doneNow)]));
    const byCrowd = pool.toSorted((a, b) => score.get(b)! - score.get(a)! || crowd(a) - crowd(b));
    const goesOn = (task: Task) => begun(task) || score.get(task)! > 0;
    for (const task of [...byCrowd.filter(goesOn), ...gates.evenly(byCrowd.filter((one) => !goesOn(one)), writing.values(), state.shares)]) {
      const { slug } = task.item;
      if (resting(task)) {
        claims.delete(slug);
        continue;
      }
      if (down || ((onlyStarted || piled) && !begun(task))) continue;
      const missingDeps = depsGraph.unresolved(slug, doneNow);
      if (missingDeps.length > 0) {
        pool.splice(pool.indexOf(task), 1);
        setAside(task, missingDeps);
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
      pool.splice(pool.indexOf(task), 1);
      claims.set(slug, { touches: task.touches, rewrites: task.rewrites });
      writing.set(slug, task);
      tell(slug, { state: "writing", attempt: (task.retry?.attempt ?? 0) + 1, note: undefined });
      log(`writing ${slug}${task.retry ? ` (attempt ${task.retry.attempt + 1})` : ""}: ${plain(writing.values())}/${places.size} places taken`);
      spawn(writeTask(task));
    }

    if (short && inFlight() === 0) {
      state.halt = "budget";
      return;
    }

    // Census: when the pool runs low, or the last one could not fill it in one answer, and something changed since.
    const idle = quiet && inFlight() === 0 && settled.length === state.booked && !busy.close;
    const low = backlog() < ahead || (state.lastFull && room() >= Math.ceil(agents / 4));
    const changed = rounds.census === 0 || state.lastFull || (state.lastFresh > 0 && state.settledSinceCensus > 0) || state.landedSinceCensus || idle;
    if (state.dry === undefined && !busy.census && !piled && !down && more() && low && changed) {
      if (!affordable()) {
        if (inFlight() === 0) state.halt = "budget";
        return;
      }
      spawn(censusRound());
    }
  }

  return dispatch;
}
