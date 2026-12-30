/** Refills the pool: how much the run could take on, and the round that asks for it. */
import { FatalRunError } from "./errors.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Run } from "./run.js";
import { sharedCensus } from "./shared-census.js";
import type { Task } from "./types.js";

/** What one census can describe well in one answer; a full one is followed by the next at once. */
const CENSUS_ITEMS = 40;

export type Census = ReturnType<typeof census>;

export function census(run: Run, items: Lifecycle) {
  const { take } = items;
  const { state, settings, usableNames, gates, places, calls, journal, office, briefs, log, phase, fact, begin, busy, withLedger, pool, ready, researching, writing, parked, claims, settled, areaOf, taken, proposed, held, landed, plain, placed, isTooling, resting, conflict, there, needed, wake } = run;
  const { areas, ahead, tooling, stallWaves } = settings;

  /** Items planned or being planned that could be written now. */
  const startable = () => ready.filter((task) => !isTooling(task) && !resting(task) && conflict(task) === undefined).length;
  const backlog = () => plain(pool) + plain(researching.values()) + startable();
  /** Items the run could take on now: every place, and some researched ahead, less what it has. */
  const room = () => places.size + ahead - plain(placed(writing.values())) - backlog();

  async function censusRound(): Promise<void> {
    const round = begin("census");
    fact({ fact: "census", round });
    state.settledSinceCensus = 0;
    state.landedSinceCensus = false;
    const wanted = Math.min(Math.max(room(), 1), CENSUS_ITEMS);
    let known = new Set<string>();
    let wants: string[] = [];
    const ask = () => {
      phase("Census");
      const mine = held();
      known = new Set([...settled.filter((entry) => entry.outcome !== "in_progress").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]), ...mine.flatMap((task) => [task.item.slug, ...(task.item.closes ?? [])]), ...proposed]);
      const rewritten = new Set([...claims.values()].flatMap((claim) => claim.rewrites));
      const merged = landed();
      const level = areas.map(({ id, name }) => `${id} (${name}): ${mine.filter((task) => task.item.area === id).length} now, ${merged.filter((slug) => areaOf.get(slug) === id).length} merged`).join("; ");
      const missing = needed(known);
      wants = missing.map(({ slug }) => slug);
      return office.census({ round, wanted, known: [...known], mine, needed: missing, taken: [...rewritten], level });
    };
    let found;
    try {
      found = await calls.insist(() => withLedger(ask));
    } catch (error) {
      if (error instanceof FatalRunError) return;
      throw error;
    } finally {
      busy.census = false;
      wake();
    }
    if (found === null) {
      log(`census w${round}: census failed (gaps ${state.lastGaps}, taking none)`);
      state.dry = "census_failed";
      return;
    }
    for (const line of briefs.put(found.briefs)) log(line);
    state.lastGaps = found.gaps_remaining;
    // A retried or newly queued item may have changed hands while the census ran; the slug decides.
    const offered = gates.groupByCause(found.items.filter((one) => !known.has(one.slug) && !taken.has(one.slug) && (tooling || one.kind !== "tooling"))).map((one): Task => ({ item: one, round, touches: [], rewrites: [] }));
    // What others wait for comes in whatever the number of picks, and so does what has to wait: nobody begins that yet.
    const here = there();
    const waits = ({ item }: Task) => item.after?.some((one) => !here.has(one)) === true;
    const brings = ({ item }: Task, one: string) => one === item.slug || item.closes?.includes(one) === true;
    // Behind those asked for, in the order of the census: what other items of this answer build on.
    const rank = (task: Task) => {
      const at = wants.findIndex((one) => brings(task, one));
      return at >= 0 ? at : offered.some(({ item }) => item.after?.some((one) => brings(task, one))) ? wants.length : Infinity;
    };
    const first = offered.filter((task) => rank(task) < Infinity).sort((a, b) => rank(a) - rank(b));
    const others = offered.filter((task) => rank(task) === Infinity);
    const kept = others.filter((task) => task.item.continue_branch);
    const picks = [
      ...kept,
      ...gates.evenly(
        others.filter((task) => !task.item.continue_branch && !waits(task)),
        [...held(), ...first, ...kept],
      ),
    ].slice(0, wanted);
    const fresh = [...first, ...picks, ...others.filter((task) => !task.item.continue_branch && waits(task))];
    state.lastFresh = fresh.length;
    state.lastFull = picks.length >= wanted;
    for (const task of fresh) {
      take(task);
      log(`queued ${task.item.slug}: area ${task.item.area ?? "-"}, backends ${(task.item.backends ?? usableNames).join("+")}`);
    }
    const missing = needed(new Set([...known, ...held().map((task) => task.item.slug)]));
    if (missing.length > 0) log(`census w${round}: skipped until a census brings what they build on: ${missing.map(({ slug, by }) => `${by.join(", ")} (no ${slug})`).join("; ")}`);
    journal.write({ e: "census", round, gaps: state.lastGaps });
    log(`census w${round}: ${found.summary} (gaps ${state.lastGaps}, taking ${fresh.map((task) => task.item.slug).join(", ") || "none"})`);
    if (fresh.length > 0) state.emptyCensus = 0;
    else {
      state.emptyCensus += 1;
      if (state.lastGaps === 0) state.dry = "no_gaps";
      else if (state.emptyCensus >= stallWaves) state.dry = "census_stalled";
    }
  }

  /** Another census, or another look at the backlog where several runs share one. */
  const { sharedRound, more } = sharedCensus(run, items, room);
  return run.demand.shared ? { censusRound: sharedRound, more, backlog, room } : { censusRound, more: () => run.rounds.census < settings.maxWaves, backlog, room };
}
