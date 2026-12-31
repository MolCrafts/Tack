/** What agents answer, read from the schemas the engine checks each answer against, and what the loop keeps about an item. */
import type { Worker } from "../core/engine.js";
import type { Speed } from "../facts.js";
import type { Pass } from "./calls.js";
import type { Answer, Schemas } from "./schemas.js";

export type Census = Answer<Schemas["census"]>;
type Found = Census["items"][number];
/** From a census, a board or a person; only its first fields are sure to be there. */
export type Item = Pick<Found, "slug" | "kind" | "title" | "acceptance"> & Partial<Found> & {
  /** What was decided about it before it had a branch. */
  decision?: string;
};

/** What the worker answers, for the item and for a repair. */
export type Stage = Answer<ReturnType<Schemas["stage"]>>;
/** Why a worker stopped and gave up its place until its lead answers. */
export type Question = NonNullable<Stage["question"]>;
export type Review = Answer<ReturnType<Schemas["review"]>>;
/** What must be fixed before a branch may merge. Without evidence it does not count. */
export type Problem = Review["problems"][number];
/** What could be better and holds nothing up: it goes to the ledger. */
export type Suggestion = Review["suggestions"][number];
/** What the agent that settled a merge says. */
export type Merged = Answer<Schemas["merged"]>;
/** What the agent says that settled a conflict between finished branches, or mended them once combined. */
export type Settling = Answer<Schemas["settling"]>;
export type Culprits = Answer<Schemas["culprits"]>;
export type Deliver = Answer<Schemas["deliver"]>;
export type Rulings = Answer<Schemas["rulings"]>;
/** What a lead says about one matter (./lead.ts). */
export type Ruling = Omit<Rulings["rulings"][number], "id">;
/** What the chief of staff answers (./chief.ts): what it learnt, the levers it pulls, and its report. */
export type Steering = Answer<Schemas["steering"]>;

/** How a live run may be stopped. */
export type StopPolicy = "immediate" | "after_steps" | "after_items" | "after_queue";

/** How a live run may be paused. */
export type PauseMode = "immediate" | "after_steps";

/** What a person tells a run that is going (./loop.ts `receive`). */
export type Message = { kind: "add"; items: Item[] } | { kind: "stop"; policy: StopPolicy } | { kind: "pause"; mode?: PauseMode } | { kind: "unpause" };

export interface Backend {
  name: string;
  /** A device of this kind is on this host. */
  device: boolean;
  /** Its tests and timings run as molq jobs. */
  remote?: boolean;
}

/** What a job used, for ./pareto.ts: from an agent's answer or the output of a check. */
export interface ResourceLogEntry {
  task_class?: "build" | "test" | "bench" | "verify" | "port" | "custom";
  backend?: string;
  cluster?: string;
  job_ref?: string;
  cpus?: number;
  memory_gib?: number;
  gpus?: number;
  time_limit_seconds?: number;
  queue_s?: number;
  run_s?: number;
  peak_rss_gib?: number;
  outcome?: "ok" | "oom" | "timeout" | "gpu_idle" | "overqueued" | "failed";
  raw_log_excerpt?: string;
}

/** What the chief said to the person who started the run. */
export interface Report {
  at: string;
  text: string;
}

export interface Gate {
  ok: boolean;
  note: string;
  /** The times were not taken, or not alike: take them again, the code is not at fault. */
  unfair?: boolean;
  /** Missed by so little that the machine's noise may have done it: time it again before anybody works on it. */
  close?: boolean;
  /** What the speed gate measured, and the speedup over the oracle it asks of each backend. */
  speeds?: Speed[];
  needs?: Record<string, number>;
}

/** A prerequisite that no item brings yet, and the items that wait for it. */
export interface Needed {
  slug: string;
  by: string[];
}

/** An unfinished item's next attempt: the branch it goes on with, what stopped the last one, and the conversations of its worker and reviewer. */
export interface Retry {
  branch: string;
  worktree?: string;
  why: string;
  attempt: number;
  /** Its merge was taken out of the target branch again: without a new commit there is nothing to merge. */
  reverted?: boolean;
  /** How often this attempt was set aside for another item: its steps are asked anew after each. */
  waited?: number;
  author?: Worker;
  reviewer?: Worker;
  /** What its worker left for whoever comes after. */
  handover?: string;
}

/** What an item waits for that needs a decision. No person is asked: its lead decides (./lifecycle.ts). */
export const OWNER = "owner";

export const DECIDED = " DECIDED by its lead: ";
/** The attempt goes on with what was decided. */
export const decided = (retry: Retry, text: string): Retry => ({ ...retry, why: `${retry.why}${DECIDED}${text}` });

/** Everything the steps of one attempt at an item have found so far. */
export interface Work {
  /** Where this walk through the steps stands in the journal (calls.ts). */
  pass?: Pass;
  item: Item;
  /** What its lead said when it took the item on. */
  order?: Ruling;
  retry?: Retry;
  /** The backends it must deliver, the CPU first. */
  required: string[];
  /** null: no answer. The worktree is the one Tack made for the item. */
  impl?: (Stage & { worktree_path?: string }) | null;
  review?: Review | null;
  /** The worker and the reviewer: every later step goes on in their conversations. */
  author?: Worker;
  reviewer?: Worker;
  /** What the worker left for whoever comes after it: reviewer, lead, a new worker, and the items that build on this one. */
  handover?: string;
  /** What the workers of the items it builds on left. */
  builds?: string;
  /** What the worker said of its last repair. */
  mended?: string;
  /** Rounds of repair it had. */
  repairs?: number;
  /** What holds it up after its last review, a missed speed among it. */
  open?: Problem[];
  /** Why the last check or repair was not good enough. */
  fault?: string;
  speed?: Gate;
  /** The commit the reviewer saw last. */
  checked?: string;
  /** Verified in an earlier run: only its merge is left. */
  earlier?: boolean;
  crashed?: string;
}

/** An item on its way through the loop. */
export interface Task {
  item: Item;
  /** The census round that found it. */
  round: number;
  /** The files it edits as far as known; its real diff is added once there is one. `rewrites`: those it restructures, which nobody else may edit meanwhile. */
  touches: string[];
  rewrites: string[];
  retry?: Retry;
  /** Its writing began before the run was cut off: it goes first. */
  begun?: boolean;
  /** An earlier part of the run left it, or it had to be taken out of the target branch: it gets its attempt also when no census is left. */
  carried?: boolean;
  /** How often a step of it got no answer. That is the service's fault: it costs the item no attempt. */
  silent?: number;
}

/** What the merge step and the ledger are told about a green item. */
export interface Done {
  slug: string;
  kind: Item["kind"];
  branch?: string;
  worktree?: string;
  /** Verified in an earlier run, at this commit only. */
  verified_commit?: string;
  /** The merge commit that brought it in. */
  merge?: string;
  closes: string[];
  repairs?: number;
  evidence: string[];
  speed?: string;
  /** Why it was held back, until that was decided. */
  why?: string;
  /** Why it is merged although something was held against it. */
  decision?: string;
  backends?: string[];
  accuracy?: string;
  /** What its worker left for the items that build on it. */
  handover?: string;
}

export type Outcome = "merged" | "handed_over" | "blocked" | "in_progress";

/** One finished attempt, as the bookkeeping reads it. */
export interface Settled {
  slug: string;
  outcome: Outcome;
  wave: number;
  note: Partial<Omit<Done, "branch">> & { branch?: string | null; attempt?: number; waits_for?: string[] };
  fault?: string;
  repairs?: number;
  implement?: string;
  review?: string;
  follow_ups?: Suggestion[];
  worktree?: string;
}
