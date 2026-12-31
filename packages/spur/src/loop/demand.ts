/**
 * The run's side of the backlog (../backlog/backlog.ts), the same for every
 * backend. An item is claimed before its first step and stays claimed until
 * its outcome is written. While the backlog cannot be reached, items at work
 * go on, what is to be written waits here, and nothing new is taken.
 */
import type { Backlog, Entry, Outcome } from "../backlog/backlog.js";
import { usable } from "../backlog/leased.js";
import { local } from "../backlog/local.js";
import { firstLine } from "./calls.js";
import type { Item } from "./types.js";

/** Between two tries while the backlog cannot be reached. */
const RETRY_MS = 60_000;
/** Minutes between two signs that the items of this run are still at work: several fit in a lease. */
export const RENEW_MIN = 20;
/** The end of a run waits for what is still to be written, as long as it gets less in this time. */
export const FLUSH_MS = 5 * 60_000;

/** Tools for the loop itself are this run's own, and so is what no ref can be named after. */
const unshared = ({ kind, slug }: Item): boolean => kind === "tooling" || !usable(slug);

export function demand(backlog: Backlog, { log, wait }: { log(line: string): void; wait(ms: number): Promise<void> }) {
  /** What this run has there. */
  const held = new Set<string>();
  /** What is under way for an item: the next step for it waits, those for others do not. */
  const chains = new Map<string, Promise<void>>();
  let showing: Promise<void> | undefined;
  let ending = Promise.resolve();
  let away = false;

  /** The one place where the network may be away: tried again until it is there, or `wait` rejects because the run is cancelled. */
  async function insist<T>(what: string, work: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        const value = await work();
        if (away) log("backlog: reached again");
        away = false;
        return value;
      } catch (error) {
        if (!away) log(`backlog: ${what}: ${firstLine(error)}; what is at work goes on, and this is tried again every minute`);
        away = true;
        await wait(RETRY_MS);
      }
    }
  }

  /** Has written what people are to see, at the pace the backlog takes it. */
  const show = (): Promise<void> => (showing ??= insist("what people see is behind", async () => { while (backlog.unshown() > 0) await backlog.show(); }).finally(() => (showing = undefined)));
  const showLater = (): void => void show().catch(() => undefined);

  /** The run does not wait for it. */
  function later(slug: string, what: string, work: () => Promise<void>): void {
    const chain = (chains.get(slug) ?? Promise.resolve())
      .then(() => insist(`${slug} ${what}`, work))
      .then(showLater, () => undefined)
      .finally(() => chains.get(slug) === chain && chains.delete(slug));
    chains.set(slug, chain);
  }

  const unwritten = (): number => chains.size + backlog.unshown() + (showing === undefined ? 0 : 1);
  /** Until everything is; rejects when the run is cancelled before. */
  async function written(): Promise<void> {
    while (unwritten() > 0) {
      await Promise.all(chains.values());
      await show();
    }
  }

  return {
    /** Others take items from it too. */
    shared: backlog !== local,

    async list(): Promise<Entry[]> {
      const entries = await insist("not read", () => backlog.list());
      showLater();
      return entries;
    },

    offer(item: Item): void {
      if (!unshared(item)) later(item.slug, "not put up", () => backlog.add(item));
    },

    /** Whether this run has the item now. */
    async claim(item: Item): Promise<boolean> {
      const { slug } = item;
      if (unshared(item) || held.has(slug)) return true;
      await chains.get(slug);
      if (!(await insist(`${slug} not claimed`, () => backlog.claim(item)))) return false;
      held.add(slug);
      showLater();
      return true;
    },

    settle(item: Item, outcome: Outcome): void {
      const { slug } = item;
      // Still at work, as everybody can see, unless an outcome was written that did not last.
      if (unshared(item) || (outcome.state === "claimed" && held.has(slug))) return;
      if (outcome.state === "claimed") held.add(slug);
      else held.delete(slug);
      later(slug, `not marked ${outcome.state}`, () => backlog.settle(item, outcome));
    },

    /** What the item builds on by now, for its card. */
    syncDeps(item: Item, note?: string): void {
      if (!unshared(item)) later(item.slug, "dependencies not updated", () => backlog.update(item, note));
    },

    /** Gives back what this run took and did not finish. */
    release(item: Item, note: string): void {
      if (held.has(item.slug)) this.settle(item, { state: "open", note });
    },

    /** false: another run takes a census now. */
    beginCensus: (): Promise<boolean> => insist("no census", () => backlog.beginCensus()),

    /** Once everybody can see what the census found: else the next one finds the same again. */
    endCensus(): void {
      ending = written()
        .then(() => insist("census not ended", () => backlog.endCensus()))
        .catch(() => undefined);
    },

    /** Says that the items of this run are still at work. */
    async renew(): Promise<void> {
      const lost = await insist("not renewed", () => backlog.renew([...held]));
      for (const slug of lost) if (held.delete(slug)) log(`${slug}: this run was not heard of for too long, and another one has taken it over; both are at it now`);
    },

    /** At the end of the run: waits for what is still to be written, but not for ever. */
    async close(ms = FLUSH_MS): Promise<void> {
      const all = Promise.all([written(), ending]);
      for (let left = Infinity; unwritten() < left; ) {
        left = unwritten();
        await Promise.race([all, wait(ms)]).catch(() => undefined);
      }
      if (unwritten() > 0) log(`backlog: ${unwritten()} changes were not written; carry this run on to write them`);
    },
  };
}
