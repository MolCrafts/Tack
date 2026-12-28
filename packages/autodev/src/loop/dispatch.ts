/** Fills every free place: called whenever something finished. */
import type { Census } from "./census.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Merging } from "./merging.js";
import type { Run } from "./run.js";
import type { Task } from "./types.js";

export interface Rounds {
  census: Census;
  merging: Merging;
  /** Merges by an agent, where the run was not given the project's commands. */
  mergeRound(): Promise<void>;
  closeRound(): Promise<void>;
}

export function dispatcher(run: Run, { researchTask, writeTask }: Lifecycle, { census: { censusRound, backlog, room }, merging: { mergeable, gatherRound, suiteRound }, mergeRound, closeRound }: Rounds) {
  const { state, settings, gates, places, calls, trunk, log, fact, tell, busy, spawn, pool, ready, researching, writing, mergeQueue, reconciling, breakers, claims, waits, settled, rounds, isTooling, plain, resting, conflict, crowd, inFlight, affordable } = run;
  const { agents, ahead, maxFailWaves, maxWaves } = settings;

  /** Places no item holds. Merges, censuses and bookkeeping keep none: they go first when one frees. */
  const open = () => places.size - plain(writing.values()) - plain(researching.values());

  function dispatch(): void {
    if (state.failStreak >= maxFailWaves * Math.ceil(agents / 2)) state.halt ??= "fail_streak";
    // Agents die one after another whatever they work on: stop here, everything kept, instead of burning through the items.
    if (calls.silent >= Math.max(agents, 4) * 3) state.halt ??= "no_answers";
    if (trunk !== undefined) {
      if (!busy.merge && state.refusal?.due !== false && !state.gaveUp && (mergeable().length > 0 || breakers.length > 0)) spawn(gatherRound(trunk));
      // Known to be red until those are out: testing it again would only find them again.
      if (!state.testing && breakers.length === 0 && state.head !== state.tested) {
        state.testing = true;
        spawn(suiteRound(trunk));
      }
    } else if (!busy.merge && mergeQueue.length > 0 && state.halt !== "no_answers") spawn(mergeRound());
    const quiet = inFlight() === 0 && !busy.merge && reconciling.size === 0 && (state.gaveUp || (mergeQueue.length === 0 && breakers.length === 0));
    if (!busy.close && state.halt !== "no_answers" && settled.length > state.booked && (quiet || settled.length - state.booked >= Math.ceil(agents / 6))) spawn(closeRound());
    if (state.halt !== undefined) return;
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
      state.halt = "budget";
      return;
    }

    // Census: when the pool runs low, or the last one could not fill it in one answer, and something changed since.
    const idle = quiet && inFlight() === 0 && settled.length === state.booked && !busy.close;
    const low = backlog() < ahead || (state.lastFull && room() >= Math.ceil(agents / 4));
    const changed = rounds.census === 0 || state.lastFull || (state.lastFresh > 0 && state.settledSinceCensus > 0) || state.landedSinceCensus || idle;
    if (state.dry === undefined && !busy.census && rounds.census < maxWaves && low && changed) {
      if (!affordable()) {
        if (inFlight() === 0) state.halt = "budget";
        return;
      }
      spawn(censusRound());
    }
  }

  return dispatch;
}
