/**
 * The run's side of the backlog (../backlog/backlog.ts), the same for every
 * backend. An item is claimed before its first step and stays claimed until
 * its outcome is written. While the backlog cannot be reached, items at work
 * go on, what is to be written waits here, and nothing new is taken.
 */
import type { Backlog, Entry, Outcome } from "../backlog/backlog.js";
import { local } from "../backlog/local.js";
import { firstLine } from "./calls.js";
import type { Item } from "./types.js";

/** Between two tries while the backlog cannot be reached. */
const RETRY_MS = 60_000;
/** Minutes between two signs that the items of this run are still at work: several fit in a lease. */
export const RENEW_MIN = 20;
/** After a cancel the run's own waiting is over at once; what is being written still gets this long. */
const CANCELLED_MS = 10_000;
const late = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, Math.min(ms, CANCELLED_MS)).unref());
/** The end of a run waits for what is still to be written, as long as it gets less in this time. */
export const FLUSH_MS = 5 * 60_000;

export type Demand = ReturnType<typeof demand>;

export function demand(backlog: Backlog, { log, wait }: { log(line: string): void; wait(ms: number): Promise<void> }) {
  /** What this run has there. */
  const held = new Map<string, Item>();
  /** Outcomes it reported last, by slug. */
  const told = new Map<string, Outcome["state"]>();
  /** What is under way for an item: the next step for it waits, those for others do not. */
  const chains = new Map<string, Promise<void>>();
  let showing: Promise<void> | undefined;
  let ending: Promise<void> | undefined;
  let away = false;
  /** The run is cancelled: what cannot be written now is not tried again. */
  let cancelled = false;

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
        // Rejects when the run is cancelled.
        await wait(RETRY_MS);
      }
    }
  }

  /** The run does not wait for it. */
  function later(slug: string, what: string, work: () => Promise<unknown>): void {
    const chain: Promise<void> = (chains.get(slug) ?? Promise.resolve())
      .then(() => insist(`${slug} ${what}`, work))
      .then(show, () => undefined)
      .finally(() => {
        if (chains.get(slug) === chain) chains.delete(slug);
      });
    chains.set(slug, chain);
  }

  /** Has written what people are to see, at the pace the backlog takes it. */
  function show(): void {
    if (cancelled || showing !== undefined || backlog.unshown() === 0) return;
    showing = insist("what people see is behind", () => backlog.show())
      .catch(() => void (cancelled = true))
      .finally(() => {
        showing = undefined;
        show();
      });
  }

  /** Until everything is written, or for `ms` nothing was. */
  async function settled(ms: number): Promise<number> {
    const left = () => chains.size + backlog.unshown() + (showing === undefined ? 0 : 1) + (ending === undefined ? 0 : 1);
    for (let before = left(); before > 0; before = left()) {
      show();
      let over = false;
      await Promise.race([Promise.all([...chains.values(), showing, ending]).then(() => (over = true)), wait(ms).catch(() => late(ms))]);
      if (cancelled || (!over && left() >= before)) break;
    }
    return left();
  }

  return {
    /** Others take items from it too. */
    shared: backlog !== local,

    async list(): Promise<Entry[]> {
      const entries = await insist("not read", () => backlog.list());
      show();
      return entries;
    },

    offer(item: Item): void {
      // Tools for the loop itself are this run's own.
      if (item.kind !== "tooling") later(item.slug, "not put up", () => backlog.add(item));
    },

    /** Whether this run has the item now. */
    async claim(item: Item): Promise<boolean> {
      const { slug, kind } = item;
      if (kind === "tooling" || held.has(slug)) return true;
      await chains.get(slug);
      if (!(await insist(`${slug} not claimed`, () => backlog.claim(item)))) return false;
      held.set(slug, item);
      told.delete(slug);
      show();
      return true;
    },

    settle(item: Item, outcome: Outcome): void {
      const { slug, kind } = item;
      if (kind === "tooling") return;
      if (outcome.state === "claimed") {
        // Still at work, as everybody can see, unless an outcome was written that did not last.
        if (!told.has(slug)) return;
        held.set(slug, item);
        told.delete(slug);
      } else {
        held.delete(slug);
        told.set(slug, outcome.state);
      }
      later(slug, `not marked ${outcome.state}`, () => backlog.settle(item, outcome));
    },

    /** Updates external card details (e.g. newly discovered prerequisite items) without releasing the claim. */
    syncDeps(item: Item, note?: string): void {
      if (item.kind === "tooling" || backlog.update === undefined) return;
      if (held.has(item.slug)) held.set(item.slug, item);
      later(item.slug, "dependencies not updated", () => backlog.update!(item, note));
    },

    /** Gives back what this run took and did not finish. */
    release(item: Item, note: string): void {
      if (held.delete(item.slug)) later(item.slug, "not given back", () => backlog.settle(item, { state: "open", note }));
    },

    /** false: another run takes a census now. */
    beginCensus: (): Promise<boolean> => insist("no census", () => backlog.beginCensus()),

    /** Once everybody can see what the census found: else the next one finds the same again. */
    endCensus(): void {
      const end: Promise<void> = (async () => {
        while (chains.size > 0 || showing !== undefined) await Promise.all([...chains.values(), showing]);
        await insist("census not ended", () => backlog.endCensus());
      })()
        .catch(() => undefined)
        .finally(() => {
          if (ending === end) ending = undefined;
        });
      ending = end;
    },

    /** Says that the items of this run are still at work. */
    async renew(): Promise<void> {
      const lost = await insist("not renewed", () => backlog.renew([...held.keys()]));
      for (const slug of lost) if (held.delete(slug)) log(`${slug}: this run was not heard of for too long, and another one has taken it over; both are at it now`);
    },

    /** At the end of the run: waits for what is still to be written, but not for ever. */
    async close(timeoutMs = FLUSH_MS): Promise<void> {
      const left = await settled(timeoutMs);
      if (left > 0) log(`backlog: ${left} changes were not written; carry this run on to write them`);
    },
  };
}
