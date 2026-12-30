/**
 * Where the items of a project wait to be taken. By default that is the run's
 * own: its ledger and journal, for one run at a time. A shared one, such as
 * GitHub's issues, lets the runs of several people work on one project: what
 * one of them takes, no other can take.
 *
 * A backend only stores; those on a tracker share how (./leased.ts). When to ask, to try again and to give up is the same
 * for all of them (../loop/demand.ts). Another one is a file here and a line
 * in `BACKENDS`.
 */
import type { Item } from "../loop/types.js";
import { type GitHubOptions, github } from "./github.js";
import { local } from "./local.js";
import { plane, type PlaneOptions } from "./plane.js";

/** `merged` stays taken for good, `blocked` and `handed_over` until a person puts the item back. */
export type EntryState = "open" | "claimed" | "merged" | "blocked" | "handed_over";

export interface Entry {
  item: Item;
  state: EntryState;
  /** The commit that brought it in, where it is merged. */
  commit?: string;
}

export interface Outcome {
  state: EntryState;
  note?: string;
  commit?: string;
}

export interface Backlog {
  /** For the log: which one it is, and who this run is there. */
  readonly name: string;
  list(): Promise<Entry[]>;
  /** Puts an item up; one that is there already stays as it is. */
  add(item: Item): Promise<void>;
  /** Takes an item for this run; thousands may ask at once. Of several that try at once, exactly one gets true; whoever has it already gets it again. */
  claim(item: Item): Promise<boolean>;
  /** Says that these are still at work; returns the ones another run has taken over. */
  renew(slugs: readonly string[]): Promise<string[]>;
  /** What became of an item this run had; `open` gives it back, `claimed` takes back an outcome that did not last. */
  settle(item: Item, outcome: Outcome): Promise<void>;
  /** Updates an item's card details (such as newly discovered `after` prerequisites) without changing its lease state. */
  update?(item: Item, note?: string): Promise<void>;
  /** One census at a time: two would find the same gaps and name them differently. false: another run takes one now. */
  beginCensus(): Promise<boolean>;
  endCensus(): Promise<void>;
  /** Outcomes that people cannot see yet: writing them may take long and holds nobody up. */
  unshown(): number;
  /** Writes them, all; asked again after an error, it goes on where it stopped. */
  show(): Promise<void>;
}

/** What every backend is told about the run. */
export interface Place {
  /** This run and those that carry it on, and no other: a name that says nothing about the machine. */
  owner: string;
  /** A directory of its own for what the backend keeps. */
  dir: string;
  /** The branch that has what is done, for everybody. */
  target: string;
  /** The project's git objects, where there are any. */
  objects?: string;
  /** The project's git directory: what a backend commits bears the name git is configured with there. */
  project?: string;
  signal: AbortSignal;
}

export type BacklogArg = string | ({ kind: string } & Record<string, unknown>);

const BACKENDS: Record<string, (options: Record<string, unknown>, place: Place) => Promise<Backlog>> = {
  local: async () => local,
  github: (options, place) => github(options as unknown as GitHubOptions, place),
  plane: (options, place) => plane(options as unknown as PlaneOptions, place),
};

export function openBacklog(arg: BacklogArg | undefined, place: Place): Promise<Backlog> {
  const { kind, ...options } = typeof arg === "object" ? arg : { kind: arg ?? "local" };
  const open = Object.hasOwn(BACKENDS, kind) ? BACKENDS[kind] : undefined;
  if (open === undefined) throw new Error(`spur: no backlog of kind ${JSON.stringify(kind)}; there are ${Object.keys(BACKENDS).join(", ")}`);
  return open(options, place);
}
