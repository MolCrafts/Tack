/**
 * Refills the pool from a backlog that several runs share. What waits there
 * is taken first, as much as this run has room for. When nothing waits, one
 * run at a time takes a census, for everybody: one agent for each area, all at
 * once, and every gap they find goes on the backlog, however many that are.
 */
import type { Entry } from "../backlog/backlog.js";
import { FatalRunError } from "./errors.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Run } from "./run.js";
import type { Item } from "./types.js";

/** Between two looks at the backlog, and between two tries to take the census. */
const LOOK_MS = 20_000;
const TURN_MS = 60_000;

export function sharedCensus(run: Run, { take, unpark }: Lifecycle, room: () => number) {
  const { state, settings, gates, calls, journal, office, briefs, log, phase, fact, begin, busy, wait, parked, depsGraph, remoteMerged, claims, settled, areaOf, taken, proposed, rounds, held, landed, there, demand, repository, branch, usableNames, wake } = run;
  const { areas, tooling, maxWaves, stallWaves } = settings;
  let looked = 0;
  let elsewhere = 0;

  /** Whether this run has every backend the item must deliver: one for a card it lacks waits for a run that has it. */
  const fits = ({ backends = [] }: Item): boolean => backends.every((name) => name === "cpu" || usableNames.includes(name));

  /** Items there that nobody has and this run could begin. */
  async function waiting(entries: readonly Entry[]): Promise<Item[]> {
    const all = new Map(entries.map((entry) => [entry.item.slug, entry]));
    // Learn prerequisites and externally merged commits from the shared backlog so locally parked items wake up too.
    let unblocked = false;
    for (const { item, state: its, commit } of entries) {
      if (item.after?.length) depsGraph.add(item.slug, item.after);
      if (its === "merged" && commit !== undefined && !remoteMerged.has(item.slug) && (await repository.contains(branch, commit))) {
        remoteMerged.add(item.slug);
        for (const closed of item.closes ?? []) remoteMerged.add(closed);
        unblocked = true;
      }
    }
    if (unblocked) unpark();
    const free = entries.filter(({ item, state: its }) => its === "open" && !taken.has(item.slug) && fits(item));
    const here = there();
    const out: Item[] = [];
    for (const { item } of free) {
      // What it builds on must be in this tree, or come with it.
      const after: string[] = [];
      for (const slug of item.after ?? []) {
        const { state: its, commit } = all.get(slug) ?? {};
        if (!here.has(slug) && !(its === "merged" && commit !== undefined && (await repository.contains(branch, commit)))) after.push(slug);
      }
      const comes = (slug: string): boolean => {
        const other = all.get(slug);
        return taken.has(slug) || (other?.state === "open" && fits(other.item));
      };
      if (after.every(comes)) out.push({ ...item, after });
    }
    // Runs that look at the same time go for different ones.
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  const fill = (items: readonly Item[]): Item[] => {
    const some = gates.evenly(items.filter(fits).map((item) => ({ item })), held()).slice(0, Math.max(room(), 1)).map(({ item }) => item);
    for (const item of some) take({ item, round: rounds.census, touches: [], rewrites: [] });
    if (some.length > 0) wake();
    return some;
  };

  /** Whether any locally parked item held by this run is waiting on a prerequisite currently claimed by another run. */
  function waitsOnClaimed(entries: readonly Entry[]): boolean {
    const all = new Map(entries.map((entry) => [entry.item.slug, entry]));
    const here = there();
    for (const { on } of parked.values()) {
      if (on.some((slug) => !here.has(slug) && all.get(slug)?.state === "claimed")) return true;
    }
    return false;
  }

  /** Takes what waits there; returns how many that were. */
  async function pull(): Promise<{ got: number; entries: Entry[]; waitingClaimed: boolean }> {
    const entries = await demand.list();
    const items = await waiting(entries);
    const unfit = entries.filter(({ item, state: its }) => its === "open" && !taken.has(item.slug) && !fits(item)).length;
    if (unfit > 0 && unfit !== elsewhere) log(`backlog: ${unfit} waiting items are for backends this run does not have (it has ${usableNames.join(", ")}); they stay there`);
    elsewhere = unfit;
    const some = fill(items);
    state.lastFresh = some.length;
    state.lastFull = items.length > some.length;
    if (some.length > 0) {
      state.emptyCensus = 0;
      log(`backlog: took ${some.length} of ${items.length} waiting items: ${some.map(({ slug }) => slug).join(", ")}`);
    }
    return { got: some.length, entries, waitingClaimed: waitsOnClaimed(entries) };
  }

  async function takeCensus(entries: readonly Entry[]): Promise<void> {
    const round = begin("census");
    fact({ fact: "census", round });
    phase("Census");
    const others = entries.filter(({ item }) => !taken.has(item.slug));
    const known = new Set([
      ...settled.filter((entry) => entry.outcome !== "in_progress").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]),
      ...held().flatMap((task) => [task.item.slug, ...(task.item.closes ?? [])]),
      ...proposed,
      ...others.flatMap(({ item }) => [item.slug, ...(item.closes ?? [])]),
    ]);
    let published = 0;
    let gaps = 0;
    let answered = false;

    const cover = async (area: { id: string; name: string } | undefined): Promise<void> => {
      const mine = <T extends { item: Item }>(all: readonly T[]) => all.filter(({ item }) => area === undefined || item.area === undefined || item.area === area.id);
      for (let part = 1; ; part += 1) {
        const found = await calls.insist(() =>
          office.census({
            round,
            wanted: Infinity,
            known: [...known].filter((slug) => area === undefined || (areaOf.get(slug) ?? area.id) === area.id),
            mine: mine(held()),
            parked: [...parked].map(([slug, { on }]) => [slug, on] as const),
            taken: [...new Set([...claims.values()].flatMap((claim) => claim.rewrites))],
            level: "",
            everything: { others: mine(others).map(({ item, state: its }) => `${item.slug}: ${item.title} (${its})`), name: [area?.id, part > 1 ? part : undefined].filter((one) => one !== undefined).join("-"), ...(area && { area }) },
          }),
        );
        if (found === null) return log(`census w${round}${area ? ` ${area.id}` : ""}: no answer`);
        answered = true;
        for (const line of briefs.put(found.briefs?.map((brief) => (area === undefined ? brief : { ...brief, area: area.id })))) log(line);
        const fresh = gates.groupByCause(found.items.filter((one) => !known.has(one.slug) && !taken.has(one.slug) && (tooling || one.kind !== "tooling")));
        for (const item of fresh) {
          if (area !== undefined) item.area = area.id;
          for (const slug of [item.slug, ...(item.closes ?? [])]) known.add(slug);
          if (item.area) areaOf.set(item.slug, item.area);
          demand.offer(item);
        }
        published += fresh.length;
        const left = fresh.filter(fits).length - (room() > 0 ? fill(fresh).length : 0);
        state.lastFresh += fresh.length;
        state.lastFull ||= left > 0;
        log(`census w${round}${area ? ` ${area.id}` : ""}: ${found.summary} (${fresh.length} items put on the backlog${found.gaps_remaining > 0 ? `, ${found.gaps_remaining} gaps still to be described` : ""})`);
        if (found.gaps_remaining === 0 || fresh.length === 0) {
          gaps += found.gaps_remaining;
          return;
        }
      }
    };
    await Promise.all(areas.length === 0 ? [cover(undefined)] : areas.map(cover));

    state.lastGaps = published + gaps;
    journal.write({ e: "census", round, gaps: state.lastGaps });
    log(`census w${round}: ${published} items put on the backlog`);
    if (!answered) state.dry = "census_failed";
    else if (published > 0) state.emptyCensus = 0;
    else {
      state.emptyCensus += 1;
      if (gaps === 0 && !waitsOnClaimed(entries)) state.dry = "no_gaps";
      else if (state.emptyCensus >= stallWaves && !waitsOnClaimed(entries)) state.dry = "census_stalled";
    }
  }

  async function sharedRound(): Promise<void> {
    busy.census = true;
    try {
      const rest = looked + LOOK_MS - Date.now();
      if (rest > 0) await wait(rest);
      state.settledSinceCensus = 0;
      state.landedSinceCensus = false;
      let { got, waitingClaimed } = await pull();
      let waitedPolls = 0;
      for (let said = false; got === 0 && (rounds.census < maxWaves || (waitingClaimed && waitedPolls < 10)); said = true) {
        if (waitingClaimed && waitedPolls < 10) {
          waitedPolls += 1;
          if (!said) log("backlog: parked items wait on prerequisites claimed by another run; polling until they merge");
          await wait(TURN_MS);
          ({ got, waitingClaimed } = await pull());
          continue;
        }
        if (await demand.beginCensus()) {
          // What another run's census put up meanwhile.
          const now = await pull();
          if (now.got === 0 && !now.waitingClaimed) await takeCensus(now.entries);
          demand.endCensus();
          if (now.waitingClaimed) {
            waitingClaimed = true;
            continue;
          }
          break;
        }
        if (!said) log("census: another run takes one now; this one takes what that finds");
        await wait(TURN_MS);
        ({ got, waitingClaimed } = await pull());
      }
    } catch (error) {
      if (error instanceof FatalRunError) return;
      throw error;
    } finally {
      looked = Date.now();
      busy.census = false;
      wake();
    }
  }

  /** Whether there may be more: a census of this run's own, or something on the backlog. */
  const more = (): boolean => rounds.census < maxWaves || state.lastFull || state.settledSinceCensus > 0;

  return { sharedRound, more };
}
