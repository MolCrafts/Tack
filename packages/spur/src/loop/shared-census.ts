/**
 * Refills the pool from a backlog that several runs share. What waits there
 * is taken first, as much as this run has room for. When nothing waits, one
 * run at a time takes a census, for everybody: one agent for each area, all at
 * once, and every gap they find goes on the backlog, however many that are.
 *
 * A run with `areas` takes the cards of those areas only. The others stay for
 * a run that has theirs, like cards for a backend this one lacks.
 */
import type { Entry } from "../backlog/backlog.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Run } from "./run.js";
import type { Item } from "./types.js";

/** Between two looks at the backlog, and between two tries to take the census. */
const LOOK_MS = 20_000;
const TURN_MS = 60_000;
/** Looks at what another run has claimed and items here wait for, before a census is taken all the same. */
const PATIENCE = 10;

export function sharedCensus(run: Run, { take, divide, unpark }: Lifecycle, room: () => number) {
  const { state, settings, gates, calls, journal, office, briefs, log, phase, fact, begin, busy, wait, parked, depsGraph, remoteMerged, claims, settled, areaOf, taken, proposed, rounds, held, there, needed, demand, repository, branch, usableNames, wake } = run;
  const { areas, byArea, tooling, maxWaves, stallWaves } = settings;
  let looked = 0;
  let staying = "";

  /** Whether this run has every backend the item must deliver: one for a card it lacks waits for a run that has it. */
  const fits = ({ backends = [] }: Item): boolean => backends.every((name) => name === "cpu" || usableNames.includes(name));

  /** The area of this run that a card names, by its id or its name as people write them. */
  const areaNamed = (named: string): string | undefined => areas.find((area) => [area.id, area.name].some((one) => one.toLowerCase() === named.toLowerCase()))?.id;

  /** Says what waits there and is not for this run, once until that changes. */
  function tellStaying(unfit: number, others: number, nameless: number): void {
    const parts = [
      unfit > 0 && `${unfit} are for backends this run does not have (it has ${usableNames.join(", ")})`,
      others > 0 && `${others} are of other areas than this run's (${areas.map(({ id }) => id).join(", ")})`,
      nameless > 0 && `${nameless} name no area (a line "Area: <id>" on the card does)`,
    ].filter(Boolean);
    const now = parts.join("; ");
    if (now !== "" && now !== staying) log(`backlog: of the waiting items ${now}; they stay there`);
    staying = now;
  }

  /** Takes as many as there is room for; returns their slugs. */
  function fill(items: readonly Item[]): string[] {
    const some = gates.evenly(items.map((item) => ({ item })), held()).slice(0, Math.max(room(), 1));
    for (const { item } of some) take({ item, round: rounds.census, touches: [], rewrites: [] });
    divide();
    if (some.length > 0) wake();
    return some.map(({ item }) => item.slug);
  }

  /** What builds on what, and what other runs have merged that is in this tree by now: items here may have waited for it. */
  async function learn(entries: readonly Entry[]): Promise<void> {
    const before = remoteMerged.size;
    for (const { item, state: its, commit } of entries) {
      depsGraph.add(item.slug, item.after ?? []);
      if (its === "merged" && commit !== undefined && !remoteMerged.has(item.slug) && (await repository.contains(branch, commit))) for (const slug of [item.slug, ...(item.closes ?? [])]) remoteMerged.add(slug);
    }
    if (remoteMerged.size > before) unpark();
  }

  /** Whether an item set aside here waits for one that another run is at. */
  function waitsOnClaimed(entries: readonly Entry[]): boolean {
    const claimed = new Set(entries.filter((entry) => entry.state === "claimed").map(({ item }) => item.slug));
    const here = there();
    return [...parked.values()].some(({ on }) => on.some((slug) => claimed.has(slug) && !here.has(slug)));
  }

  /** Takes what waits there. */
  async function pull(): Promise<{ got: number; entries: Entry[] }> {
    const entries = await demand.list();
    await learn(entries);
    const open = entries.filter(({ item, state: its }) => its === "open" && !taken.has(item.slug)).map(({ item }) => item);
    const ours = byArea ? open.flatMap((item) => { const area = areaNamed(item.area ?? ""); return area === undefined ? [] : [{ ...item, area }]; }) : open;
    const free = ours.filter(fits);
    const nameless = byArea ? open.filter(({ area }) => !area).length : 0;
    tellStaying(ours.length - free.length, open.length - ours.length - nameless, nameless);
    // What an item builds on must be in this tree, or come with it.
    const here = there();
    const comes = new Set([...taken, ...free.map(({ slug }) => slug)]);
    const items = free
      .map((item) => ({ ...item, after: (item.after ?? []).filter((slug) => !here.has(slug)) }))
      .filter(({ after }) => after.every((slug) => comes.has(slug)))
      // Runs that look at the same time go for different ones.
      .map((item) => ({ item, at: Math.random() }))
      .sort((a, b) => a.at - b.at)
      .map(({ item }) => item);
    const got = fill(items);
    state.lastFresh = got.length;
    state.lastFull = items.length > got.length;
    if (got.length > 0) {
      state.emptyCensus = 0;
      log(`backlog: took ${got.length} of ${items.length} waiting items: ${got.join(", ")}`);
    }
    return { got: got.length, entries };
  }

  async function takeCensus(entries: readonly Entry[]): Promise<void> {
    const round = begin("census");
    fact({ fact: "census", round });
    phase("Census");
    const others = entries.filter(({ item }) => !taken.has(item.slug));
    const known = new Set([
      ...settled.filter((entry) => entry.outcome !== "in_progress").flatMap((entry) => [entry.slug, ...(entry.note.closes ?? [])]),
      ...[...held(), ...others].flatMap(({ item }) => [item.slug, ...(item.closes ?? [])]),
      ...proposed,
    ]);
    let published = 0;
    let gaps = 0;
    let answered = false;

    async function cover(area?: { id: string; name: string }): Promise<void> {
      const ours = (id: string | undefined) => area === undefined || id === undefined || id === area.id;
      for (let part = 1; ; part += 1) {
        const name = [area?.id, part > 1 && part].filter(Boolean).join("-");
        const found = await calls.insist(() =>
          office.census({
            round,
            wanted: Infinity,
            known: [...known].filter((slug) => ours(areaOf.get(slug))),
            mine: held().filter(({ item }) => ours(item.area)),
            needed: needed(known),
            taken: [...new Set([...claims.values()].flatMap((claim) => claim.rewrites))],
            level: "",
            everything: { others: others.filter(({ item }) => ours(item.area)).map(({ item, state: its }) => `${item.slug}: ${item.title} (${its})`), name, ...(area && { area }) },
          }),
        );
        const title = `census w${round}${name && ` ${name}`}`;
        if (found === null) return log(`${title}: no answer`);
        answered = true;
        for (const line of briefs.put(found.briefs?.map((brief) => ({ ...brief, ...(area && { area: area.id }) })))) log(line);
        const fresh = gates.groupByCause(found.items.filter((one) => !known.has(one.slug) && !taken.has(one.slug) && (tooling || one.kind !== "tooling")));
        for (const item of fresh) {
          if (area !== undefined) item.area = area.id;
          if (item.area) areaOf.set(item.slug, item.area);
          for (const slug of [item.slug, ...(item.closes ?? [])]) known.add(slug);
          demand.offer(item);
        }
        published += fresh.length;
        state.lastFresh += fresh.length;
        const fit = fresh.filter(fits);
        if (fit.length > (room() > 0 ? fill(fit).length : 0)) state.lastFull = true;
        log(`${title}: ${found.summary} (${fresh.length} items put on the backlog${found.gaps_remaining > 0 ? `, ${found.gaps_remaining} gaps still to be described` : ""})`);
        if (found.gaps_remaining === 0 || fresh.length === 0) {
          gaps += found.gaps_remaining;
          return;
        }
      }
    }
    await Promise.all(areas.length === 0 ? [cover()] : areas.map(cover));

    state.lastGaps = published + gaps;
    journal.write({ e: "census", round, gaps: state.lastGaps });
    log(`census w${round}: ${published} items put on the backlog`);
    state.emptyCensus = published > 0 ? 0 : state.emptyCensus + (answered ? 1 : 0);
    if (!answered) state.dry = "census_failed";
    else if (published === 0 && !waitsOnClaimed(entries)) {
      if (gaps === 0) state.dry = "no_gaps";
      else if (state.emptyCensus >= stallWaves) state.dry = "census_stalled";
    }
  }

  /** Looks at the backlog until there is something to take, or a census was taken. */
  async function look(): Promise<void> {
    const rest = looked + LOOK_MS - Date.now();
    if (rest > 0) await wait(rest);
    state.settledSinceCensus = 0;
    state.landedSinceCensus = false;
    for (let looks = 0, said = false; ; said = true) {
      const { got, entries } = await pull();
      if (got > 0) return;
      if (waitsOnClaimed(entries) && looks < PATIENCE) {
        looks += 1;
        if (!said) log("backlog: parked items wait on prerequisites claimed by another run; polling until they merge");
      } else if (rounds.census >= maxWaves) return;
      else if (await demand.beginCensus()) {
        // What another run's census put up meanwhile.
        const now = await pull();
        if (now.got === 0) await takeCensus(now.entries);
        return demand.endCensus();
      } else if (!said) log("census: another run takes one now; this one takes what that finds");
      await wait(TURN_MS);
    }
  }

  async function sharedRound(): Promise<void> {
    busy.census = true;
    try {
      await look();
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
