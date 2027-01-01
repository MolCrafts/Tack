/**
 * A backlog on any tracker of cards: GitHub's issues (./github.ts), Plane's
 * work items (./plane.ts). The card says what became of an item, a lease
 * (./leases.ts) who is at it now, since on a tracker two can take one card at
 * once and neither is told. A tracker only reads and writes cards.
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
import type { Item } from "../loop/types.js";
import type { Backlog, Entry, EntryState, Place } from "./backlog.js";
import { type Lease, type Leases, latest } from "./leases.js";

/** Where a run puts a card. `merged` waits for its commit to reach the shared branch, `done` has. */
export type Written = EntryState | "done";

export interface Card {
  id: string;
  /** What people call it: `#42` on GitHub, `ATV-12` on Plane. */
  ref: string;
  item: Item;
  /** `idea`: not to be taken yet. */
  column: Written | "idea";
  /** Somebody's name is on it. */
  assigned: boolean;
  /** When it was changed last, in ms. */
  updated: number;
}

/** What a card is to say: the item, and for people what it builds on ("" when nothing). */
export interface Content {
  item: Item;
  depends: string;
}

export interface Tracker<C extends Card> {
  /** For the log, with whose account the run uses. */
  name: string;
  /** `create` finds the card that another run has just written. */
  finds: boolean;
  /** Those changed since then (in ms), oldest card first. */
  cards(since: number): Promise<C[]>;
  /** In the columns `named` this account's name is on the card. */
  create(content: Content, column: Written): Promise<C>;
  /** Moves a card, writes what it builds on, or both; the words of a person stay. Nothing happens to one a person has deleted. */
  change(card: C, to: { column?: Written | undefined; content?: Content | undefined }): Promise<C>;
  comment(card: C, text: string): Promise<unknown>;
}

/** How long an item stays taken after its run was last heard of. */
export const LEASE_MS = 2 * 60 * 60_000;
/** Cards are read again in full this often, to see which were deleted; else only what changed. */
const FULL_MS = 30 * 60_000;
/** Clocks and copies of the tracker's database differ by less. */
const OVERLAP_MS = 2 * 60_000;
/** A card nobody has written for so long is written by whoever sees it: its run is gone. */
const FORGOTTEN_MS = 30 * 60_000;

export const named = (column: Written): boolean => column === "claimed" || column === "merged";
/** A slug names branches, directories and refs. */
export const usable = (slug: string): boolean => /^[A-Za-z0-9](?:[\w-]|\.(?!\.|lock$|$)){0,99}$/.test(slug);
/** Where things are on this machine is nobody's business and of no use elsewhere. */
const placeless = (text: string) => text.replace(/(^|[\s"'`(=:,])(?:\/[^\s/"'`),:]+){2,}(?=\/|[\s"'`),:]|$)/g, (path, before: string) => `${before}…/${path.split("/").at(-1)}`);
const shown = (text: string): string => placeless(text).replace(/[@#\p{Cc}]/gu, " ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\s+/g, " ").trim().slice(0, 1800);
/** A title is plain text everywhere: nothing in it is escaped. */
export const titled = ({ title, slug }: Item): string => placeless(title).replace(/[@\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) || slug;

/** What a card says to people, by heading, besides what it builds on. */
export const facts = (item: Item): [name: string, value: string][] =>
  Object.entries({
    Area: item.area,
    Why: item.rationale,
    "Done when": item.acceptance,
    Reference: item.oracle_ref,
    "Entry point": item.entry_point,
    Benchmark: item.benchmark,
    Backends: item.backends?.join(", "),
    "Also closes": item.closes?.join(", "),
  }).flatMap(([name, value]) => (value ? [[name, shown(value)]] : []));

/** The item for the card to keep, as JSON without a character that means something in HTML, Markdown or a mention. */
export function packed(item: Item): string {
  // A branch of this machine is no use to others.
  const { continue_branch: _branch, continue_why: _why, ...rest } = item;
  return JSON.stringify(rest, (_, value: unknown) => (typeof value === "string" ? placeless(value) : value)).replace(/[<>@&]/g, (sign) => `\\u00${sign.charCodeAt(0).toString(16)}`);
}

/** The area a card names in a line of its own, as `facts` writes it or a person does. */
const areaIn = (text: string): string | undefined => /^\s*(?:\*\*)?area(?:\*\*)?\s*:(?:\*\*)?[ \t]*(\S.*?)\s*$/im.exec(text)?.[1];

/** The item a card keeps; one without, which a person wrote or broke, is its title and text. A title or an area that a person changed counts. */
export function unpacked(json: string | undefined, card: { slug: string; title: string; text: string }): Item {
  const area = areaIn(card.text);
  try {
    const item = JSON.parse(json ?? "") as Item;
    if (item.slug && usable(item.slug)) return { ...item, title: card.title, ...(area && { area }) };
  } catch {
    // Not JSON.
  }
  return { slug: card.slug, kind: "capability", title: card.title, acceptance: card.text.trim() || card.title, ...(area && { area }) };
}

/** What is still to be written on a card. */
interface Pending {
  item: Item;
  column?: Written;
  /** What it builds on is to be written anew. */
  rewrite?: boolean;
  notes: string[];
}

export async function leased<C extends Card>(tracker: Tracker<C>, leases: Leases, { owner: me, target }: Place, now: () => number): Promise<Backlog> {
  const cards = new Map<string, C>();
  const pending = new Map<string, Pending>();
  const claims = (slug: string) => `claims/${slug}`;
  const leaseOf = (slug: string) => leases.get(claims(slug));
  let marks: Promise<unknown>[] = [];
  let newest = 0;
  let full = 0;
  let counting = false;

  const readCards = latest(async () => {
    const whole = now() - full > FULL_MS;
    const read = await tracker.cards(whole ? 0 : newest - OVERLAP_MS);
    if (whole) {
      cards.clear();
      full = now();
    }
    for (const card of read) {
      // Should an item have two cards, every run takes the same one.
      if ((cards.get(card.item.slug) ?? card).id === card.id) cards.set(card.item.slug, card);
      newest = Math.max(newest, card.updated);
    }
  });

  const elsewhere = (lease: Lease | undefined): boolean => lease !== undefined && lease.by !== me && lease.until > now();
  const renewed = (lease: Lease | undefined): Lease | undefined => (elsewhere(lease) ? undefined : { ...lease, by: me, until: now() + LEASE_MS });
  const said = (column: Written, commit?: string): Lease => ({ by: me, until: column === "claimed" ? now() + LEASE_MS : 0, column, at: now(), commit });

  function stateOf(card: C | undefined, lease: Lease | undefined): EntryState {
    const live = lease !== undefined && lease.until > now();
    // The card does not say it yet.
    if (lease?.column !== undefined && !lease.shown) return lease.column === "done" ? "merged" : lease.column === "claimed" && !live ? "open" : lease.column;
    // Deleted by a person, when it was there.
    if (card === undefined) return lease === undefined ? "open" : "merged";
    const { column, assigned } = card;
    if (column === "done") return "merged";
    if (column === "merged" || column === "blocked" || column === "handed_over") return column;
    if (column === "idea" || live) return "claimed";
    // At work without a lease ever, or with a name on it while it is open: a person's. With a lease that ran out, its run is gone.
    return column === "claimed" ? (lease === undefined ? "claimed" : "open") : assigned ? "claimed" : "open";
  }

  /** Has a card written, behind everything that waits already. */
  function show(item: Item, change: { column: Written } | { rewrite: true }, note?: string): void {
    const { notes = [], ...before } = pending.get(item.slug) ?? {};
    if (note) notes.push(note);
    pending.set(item.slug, { ...before, item, ...change, notes });
  }

  async function write(slug: string, job: Pending): Promise<void> {
    const { item, column, rewrite, notes } = job;
    // Another run that has taken it since writes its card.
    if (!elsewhere(leaseOf(slug))) {
      if (!tracker.finds && !cards.has(slug)) await readCards();
      const content = { item, depends: (item.after ?? []).map((one) => `${shown(one)}${cards.has(one) ? ` (${cards.get(one)!.ref})` : ""}`).join(", ") };
      let card = cards.get(slug);
      if (card !== undefined) card = await tracker.change(card, { column, content: rewrite ? content : undefined });
      else if (column !== undefined) card = await tracker.create(content, column);
      if (card !== undefined) cards.set(slug, card);
      // Not waited for here: many go in one push. For one that fails, `list` has the card written again.
      if (column !== undefined) marks.push(leases.move(claims(slug), (lease) => (lease?.column === column && !lease.shown ? { ...lease, shown: true } : undefined)).catch(() => undefined));
      for (; card !== undefined && notes.length > 0; notes.shift()) await tracker.comment(card, shown(notes[0]!));
    }
    // Another change that came meanwhile is still to be written.
    if (pending.get(slug) === job) pending.delete(slug);
  }

  await leases.refresh();
  await readCards();
  return {
    name: `${tracker.name}-${me}`,

    async list() {
      // The leases first: a card that is said to be written is then read as written.
      await leases.refresh();
      await readCards();
      const arrived = await leases.reached(target, [...cards.values()].flatMap(({ item, column }) => (column === "merged" ? (leaseOf(item.slug)?.commit ?? []) : [])));
      const out: Entry[] = [];
      for (const card of cards.values()) {
        const { item, column } = card;
        const lease = leaseOf(item.slug);
        if (lease?.column !== undefined && !pending.has(item.slug) && (lease.by === me || now() - lease.at! > FORGOTTEN_MS)) {
          if (column === "merged" && arrived.includes(lease.commit!)) {
            await leases.move(claims(item.slug), () => said("done", lease.commit));
            show(item, { column: "done" });
          } else if (!lease.shown && (lease.column !== "claimed" || lease.until > now())) show(item, { column: lease.column });
        }
        out.push({ item, state: stateOf(card, lease), commit: lease?.commit });
      }
      // Put up by this run a moment ago.
      for (const [slug, { item }] of pending) if (!cards.has(slug)) out.push({ item, state: stateOf(undefined, leaseOf(slug)) });
      return out;
    },

    async add(item) {
      // Of two runs that found the same gap, the one that gets the name writes the card.
      if (!cards.has(item.slug) && (await leases.move(claims(item.slug), (lease) => (lease === undefined ? said("open") : undefined)))) show(item, { column: "open" });
    },

    async claim(item) {
      const { slug } = item;
      const won = await leases.move(claims(slug), async (lease) => {
        // The card says something else than what this backlog wrote on it: a person moved it, or it was read too early.
        if (lease?.shown && lease.column !== cards.get(slug)?.column) await readCards();
        const state = stateOf(cards.get(slug), lease);
        return state === "open" || (lease?.by === me && state !== "merged") ? said("claimed") : undefined;
      });
      if (won) show(item, { column: "claimed" });
      return won;
    },

    async renew(slugs) {
      const [kept] = await Promise.all([Promise.all(slugs.map((slug) => leases.move(claims(slug), renewed))), counting && leases.move("census", renewed)]);
      return slugs.filter((_, i) => !kept[i]);
    },

    async settle(item, { state, note, commit }) {
      // Taken over by another run: what it does is not ours to change, but that this is merged spares it the work.
      if (await leases.move(claims(item.slug), (lease) => (state !== "merged" && elsewhere(lease) ? undefined : said(state, commit)))) show(item, { column: state }, note);
    },

    update: async (item, note) => show(item, { rewrite: true }, note),

    beginCensus: async () => (counting = await leases.move("census", renewed)),
    async endCensus() {
      counting = false;
      await leases.move("census", (lease) => (lease?.by === me ? { by: me, until: 0 } : undefined));
    },

    unshown: () => pending.size,
    async show() {
      for (let i = 0; pending.size > 0; i++) {
        // Who took what since: every now and then is enough.
        if (i % 50 === 0) await leases.refresh();
        await write(...pending.entries().next().value!);
      }
      await Promise.all(marks);
      marks = [];
    },
  };
}
