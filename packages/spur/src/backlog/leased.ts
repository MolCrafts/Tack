/**
 * A backlog on any tracker of cards: GitHub's issues (./github.ts), Plane's
 * work items (./plane.ts). The card says what became of an item, a lease
 * (./leases.ts) who is at it now, since on a tracker two can take one card at
 * once and neither is told. A tracker only reads, writes and moves cards.
 *
 * Trackers answer slowly and only so often (Plane: 60 requests a minute), and
 * thousands of agents take items here. So a claim needs the leases alone, many
 * in one push, and the cards follow behind: of several changes to one card
 * only the last is written.
 *
 * People take part by what they do with a card: one they take is theirs, one
 * they finish is done, one they put back is open again, and one they write is
 * taken like any other.
 */
import { prose } from "../delivery/github.js";
import type { Item } from "../loop/types.js";
import type { Backlog, Entry, EntryState, Outcome, Place } from "./backlog.js";
import { type Lease, type Leases, latest } from "./leases.js";

/** Where a card is. `merged` waits for its commit to reach the shared branch, `done` has; `idea` is not to be taken yet. */
export type Column = EntryState | "done" | "idea";

export interface Card {
  id: string;
  item: Item;
  column: Column;
  /** Somebody's name is on it. */
  assigned: boolean;
  /** When it was changed last, in ms. */
  updated: number;
}

export interface Tracker {
  /** For the log. */
  name: string;
  /** Whose account the run uses. */
  user: string;
  /** Those changed since then (in ms), oldest card first; all of them without `since`. */
  cards(since?: number): Promise<Card[]>;
  /** `create` finds the card that another run has just written. */
  finds: boolean;
  /** Writes a card into a column. */
  create(item: Item, column: Column): Promise<Card>;
  /** Moves a card; in `claimed` and `merged` it has this account's name on it, in `open`, `blocked` and `handed_over` nobody's. false: a person has deleted it. */
  move(card: Card, column: Column): Promise<boolean>;
  comment(card: Card, text: string): Promise<void>;
}

/** How long an item stays taken after its run was last heard of. */
export const LEASE_MS = 2 * 60 * 60_000;
/** Cards are read again in full this often, to see which were deleted; else only what changed. */
const FULL_MS = 30 * 60_000;
/** Clocks and copies of the tracker's database differ by less. */
const OVERLAP_MS = 2 * 60_000;
/** A card nobody has written for so long is written by whoever sees it: its run is gone. */
const FORGOTTEN_MS = 30 * 60_000;

/** A slug names branches, directories and refs. */
export const usable = (slug: unknown): slug is string => typeof slug === "string" && /^[A-Za-z0-9](?:[\w-]|\.(?!\.|lock$|$))*$/.test(slug) && slug.length <= 100;
/** Where things are on this machine is nobody's business and of no use elsewhere. */
const placeless = (text: string) => text.replace(/(^|[\s"'`(=:,])(?:\/[^\s/"'`),:]+){2,}(?=\/|[\s"'`),:]|$)/g, (path, before: string) => `${before}…/${path.split("/").at(-1)}`);
export const shown = (text: string): string => prose(placeless(text));
/** A title is plain text everywhere: nothing in it is escaped. */
export const titled = ({ title, slug }: Item): string => placeless(title).replace(/[@\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) || slug;

/** What a card says to people, by heading. */
export const facts = (item: Item): [name: string, value: string][] =>
  (
    [
      ["Why", item.rationale],
      ["Done when", item.acceptance],
      ["Reference", item.oracle_ref],
      ["Entry point", item.entry_point],
      ["Benchmark", item.benchmark],
      ["Backends", item.backends?.join(", ")],
      ["Also closes", item.closes?.join(", ")],
    ] as const
  ).flatMap(([name, value]) => (value ? [[name, shown(value)] as [string, string]] : []));

/** The item for the card to keep, as JSON without a character that means something in HTML, Markdown or a mention. */
export function packed(item: Item): string {
  // A branch of this machine is no use to others.
  const { continue_branch: _branch, continue_why: _why, ...rest } = item;
  return JSON.stringify(rest, (_, value: unknown) => (typeof value === "string" ? placeless(value) : value)).replace(/[<>@&]/g, (sign) => `\\u${sign.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const KINDS: readonly Item["kind"][] = ["capability", "backend", "perf", "refactor", "tooling"];

/** The item a card keeps; one a person wrote is its title and text. */
export function unpacked(json: string | undefined, card: { slug: string; title: string; text: string }): Item {
  if (json !== undefined) {
    try {
      const item = JSON.parse(json) as Item;
      if (usable(item.slug) && KINDS.includes(item.kind) && typeof item.acceptance === "string") return { ...item, title: card.title };
    } catch {
      // Edited by hand and broken: then it is read as a person's.
    }
  }
  return { slug: card.slug, kind: "capability", title: card.title, acceptance: card.text.trim() || card.title };
}

/** What is still to be written on a card. */
interface Pending {
  item: Item;
  column?: Column | undefined;
  notes: string[];
}

export function leased(tracker: Tracker, leases: Leases, place: Place, now: () => number): Backlog {
  // The leases may be in a public repository: they say which run, not whose.
  const me = place.owner;
  const cards = new Map<string, Card>();
  const pending = new Map<string, Pending>();
  const claims = (slug: string) => `claims/${slug}`;
  const leaseOf = (slug: string) => leases.get(claims(slug));
  let newest: number | undefined;
  let full = 0;
  let counting = false;

  const readCards = latest(async () => {
    const whole = newest === undefined || now() - full > FULL_MS;
    const read = await tracker.cards(whole ? undefined : newest! - OVERLAP_MS);
    if (whole) {
      cards.clear();
      full = now();
    }
    for (const card of read) {
      const other = cards.get(card.item.slug);
      // Should an item have two cards, every run takes the same one.
      if (other === undefined || other.id === card.id) cards.set(card.item.slug, card);
      newest = Math.max(newest ?? 0, card.updated);
    }
    newest ??= 0;
  });

  function stateOf(card: Card | undefined, lease: Lease | undefined): EntryState {
    const live = lease !== undefined && lease.until > now();
    // The card does not say it yet.
    if (lease?.column !== undefined && lease.shown !== true) return lease.column === "claimed" ? (live ? "claimed" : "open") : lease.column === "done" ? "merged" : (lease.column as EntryState);
    // Deleted by a person, when it was there.
    if (card === undefined) return lease?.shown === true ? "merged" : live ? "claimed" : "open";
    const { column, assigned } = card;
    if (column === "done") return "merged";
    if (column === "merged" || column === "blocked" || column === "handed_over") return column;
    if (column === "idea" || live) return "claimed";
    // At work without a lease ever, or with a name on it while it is open: a person's. With a lease that ran out, its run is gone.
    return (column === "claimed" && lease === undefined) || (column === "open" && assigned) ? "claimed" : "open";
  }

  /** Has a card written, behind everything that waits already. */
  function show(item: Item, column: Column | undefined, note?: string): void {
    const job: Pending = pending.get(item.slug) ?? { item, notes: [] };
    if (column !== undefined) job.column = column;
    if (note) job.notes.push(note);
    pending.set(item.slug, job);
  }

  async function write(slug: string, job: Pending): Promise<void> {
    const { column } = job;
    const lease = leaseOf(slug);
    if (column !== undefined && lease !== undefined && lease.by !== me && lease.until > now()) {
      // Another run has taken it since, and writes its card.
      job.column = undefined;
    } else if (column !== undefined) {
      if (newest === undefined || (!tracker.finds && !cards.has(slug))) await readCards();
      const card = cards.get(slug);
      if (card === undefined) cards.set(slug, await tracker.create(job.item, column));
      else if (await tracker.move(card, column)) cards.set(slug, { ...card, column, assigned: column === "claimed" || column === "merged" || (card.assigned && column === "done") });
      // Written anew meanwhile: that is still to come.
      if (job.column === column) job.column = undefined;
      const mark = leases.move(claims(slug), (its) => (its !== undefined && its.column === column && its.shown !== true ? { ...its, shown: true } : undefined));
      // It is waited for once all cards are written, which may be minutes from now: until then a failure is nobody's.
      mark.catch(() => undefined);
      written.push(mark);
    }
    while (job.notes.length > 0) {
      const card = cards.get(slug);
      if (card !== undefined) await tracker.comment(card, shown(job.notes[0]!));
      job.notes.shift();
    }
    if (job.column === undefined && job.notes.length === 0) pending.delete(slug);
  }
  let written: Promise<unknown>[] = [];

  const mineOrFree = (lease: Lease | undefined) => (lease === undefined || lease.by === me || lease.until <= now() ? { ...lease, by: me, until: now() + LEASE_MS } : undefined);

  return {
    name: `${tracker.name} as ${tracker.user}-${me}`,

    async list() {
      // The leases first: a card that is said to be written is then read as written.
      await leases.refresh();
      await readCards();
      const arrived = await leases.reached(place.target, [...cards.values()].flatMap((card) => (card.column === "merged" ? (leaseOf(card.item.slug)?.commit ?? []) : [])));
      const out: Entry[] = [];
      for (const card of cards.values()) {
        const { item } = card;
        const lease = leaseOf(item.slug);
        const ours = lease?.by === me || (lease?.at !== undefined && now() - lease.at > FORGOTTEN_MS);
        if (ours && !pending.has(item.slug)) {
          if (card.column === "merged" && lease?.commit !== undefined && arrived.has(lease.commit)) {
            await leases.move(claims(item.slug), (its) => its && { ...its, column: "done", shown: false, at: now() });
            show(item, "done");
          } else if (lease?.column !== undefined && lease.shown !== true && (lease.column !== "claimed" || lease.until > now())) show(item, lease.column as Column);
        }
        out.push({ item, state: stateOf(card, lease), ...(lease?.commit !== undefined && { commit: lease.commit }) });
      }
      // Put up by this run a moment ago.
      for (const [slug, { item }] of pending) if (!cards.has(slug)) out.push({ item, state: stateOf(undefined, leaseOf(slug)) });
      return out;
    },

    async add(item) {
      const { slug } = item;
      if (!usable(slug) || cards.has(slug)) return;
      // Of two runs that found the same gap, the one that gets the name writes the card.
      if (await leases.move(claims(slug), (lease) => (lease === undefined ? { by: me, until: 0, column: "open", at: now() } : undefined))) show(item, "open");
    },

    async claim(item) {
      const { slug } = item;
      if (!usable(slug)) return true;
      if (newest === undefined) await readCards();
      let checked = false;
      const won = await leases.move(claims(slug), async (lease) => {
        // The card says something else than what this backlog wrote on it: a person moved it, or it was read too early.
        if (lease?.shown === true && lease.column !== cards.get(slug)?.column && !checked) {
          checked = true;
          await readCards();
        }
        const state = stateOf(cards.get(slug), lease);
        return state === "open" || (lease?.by === me && state !== "merged") ? { ...(lease?.commit !== undefined && { commit: lease.commit }), by: me, until: now() + LEASE_MS, column: "claimed", at: now() } : undefined;
      });
      if (won) show(item, "claimed");
      return won;
    },

    async renew(slugs) {
      const [kept] = await Promise.all([Promise.all(slugs.map(async (slug) => !usable(slug) || (await leases.move(claims(slug), mineOrFree)))), counting && leases.move("census", mineOrFree)]);
      return slugs.filter((_, i) => !kept[i]);
    },

    async settle(item, { state, note, commit }: Outcome) {
      const { slug } = item;
      if (!usable(slug)) return;
      // Taken over by another run: what it does is not ours to change, but that this is merged spares it the work.
      const done = await leases.move(claims(slug), (lease) =>
        state !== "merged" && lease !== undefined && lease.by !== me && lease.until > now() ? undefined : { by: me, until: state === "claimed" ? now() + LEASE_MS : 0, column: state, at: now(), ...(commit !== undefined && { commit }) },
      );
      if (done) show(item, state, note);
    },

    async beginCensus() {
      counting = await leases.move("census", mineOrFree);
      return counting;
    },
    async endCensus() {
      counting = false;
      await leases.move("census", (lease) => (lease?.by === me ? { by: me, until: 0 } : undefined));
    },

    unshown: () => pending.size,
    async show() {
      for (let begun = 0; pending.size > 0; begun += 1) {
        // Who took what since: every now and then is enough.
        if (begun % 50 === 0) await leases.refresh();
        const [slug, job] = pending.entries().next().value!;
        await write(slug, job);
      }
      const marks = written;
      written = [];
      await Promise.all(marks);
    },
  };
}
