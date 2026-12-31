/**
 * What agents answer (their schemas are in ./schemas.ts) and what the loop
 * keeps about an item. An answer is checked against its schema by the engine,
 * and only `required` fields are sure to be there.
 */
import type { Worker } from "../core/engine.js";
import type { Effort } from "../core/effort.js";
import type { Speed } from "../facts.js";
import type { BriefChange } from "./briefs.js";
import type { Pass } from "./calls.js";
import type { NewAdvice, Wanted } from "./tuning.js";

export interface Item {
  slug: string;
  kind: "capability" | "backend" | "perf" | "refactor" | "tooling";
  title: string;
  acceptance: string;
  area?: string;
  rationale?: string;
  oracle_ref?: string;
  files?: string;
  backends?: string[];
  entry_point?: string;
  shared_cause?: string;
  closes?: string[];
  irreversible?: string;
  benchmark?: string;
  /** Unfinished work of an earlier run: the branch to go on with, and where it stopped. */
  continue_branch?: string;
  continue_why?: string;
  /** It starts when these items are merged. */
  after?: string[];
  /** The existing files it edits, as far as the census knows. */
  touches?: string[];
  /** What was decided about it before it had a branch. */
  decision?: string;
}

/** How a live run may be stopped. */
export type StopPolicy = "immediate" | "after_steps" | "after_items" | "after_queue";

/** How a live run may be paused. */
export type PauseMode = "immediate" | "after_steps";

/** What a person tells a run that is going (./loop.ts `receive`). */
export type Message =
  | { kind: "add"; items: Item[] }
  | { kind: "stop"; policy: StopPolicy }
  | { kind: "pause"; mode?: PauseMode }
  | { kind: "unpause" };

/** What a lead says about one matter (./lead.ts). */
export interface Ruling {
  decision: "go_on" | "accept" | "give_up";
  text: string;
  /** Of an item it takes on: what has to be looked up before it is written; "" when nothing has. */
  study?: string;
  /** Of an item it takes on: how hard its worker and its reviewer think, unless the person who started the run said it. */
  effort?: Effort;
}

export interface Rulings {
  rulings: (Ruling & { id: string })[];
  briefs?: BriefChange[];
}

/** Why a worker stopped and gave up its place until its lead answers. */
export interface Question {
  stuck: string;
  options: string;
  prefers: string;
}

export interface Backend {
  name: string;
  /** A device of this kind is on this host. */
  device: boolean;
  /** Its tests and timings run as molq jobs. */
  remote?: boolean;
  build?: string;
  test?: string;
}

/** Structured or raw-log telemetry from compute/build jobs read by the agent so Spur can refine the Pareto frontier. */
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
  cpu_util_pct?: number;
  gpu_util_pct?: number;
  exit_code?: number;
  outcome?: "ok" | "oom" | "timeout" | "gpu_idle" | "overqueued" | "failed";
  cache_hit?: boolean;
  raw_log_excerpt?: string;
  note?: string;
}

/** What the worker answers, for the item and for a repair. */
export interface Stage {
  status: "green" | "red" | "blocked";
  summary: string;
  worktree_path?: string;
  branch?: string;
  head_sha?: string;
  test_commands?: string;
  /** What whoever comes after would otherwise have to find out again. */
  handover?: string;
  /** The benchmark as timed at head_sha. */
  backends?: BackendResult[];
  t_oracle_s?: number;
  oracle_threads?: number;
  /** Not green because of something elsewhere: slugs of other items, or OWNER. */
  waits_for?: string[];
  question?: Question;
  /** Resource & timing observations read from molq/build logs for Spur's Pareto allocator. */
  resource_logs?: ResourceLogEntry[];
}

export interface BackendResult {
  backend: string;
  built: boolean;
  ran: boolean;
  tests_ok?: boolean;
  accuracy_ok?: boolean;
  max_error?: string;
  t_s?: number;
  /** CPU threads that really computed in that timing. */
  threads?: number;
  t_before_s?: number;
  notes?: string;
}

export interface Evidence {
  backend: string;
  entry_point: string;
  public: boolean;
  command: string;
  action?: string;
  state: string;
  path: string;
}

/** What the reviewer answers: what it ran, what it saw, and what holds the branch up. */
export interface Review {
  status: "green" | "red" | "blocked";
  summary: string;
  test_commands: string;
  backends: BackendResult[];
  head_sha?: string;
  evidence?: Evidence[];
  /** What a git revert would not undo. */
  irreversible?: string;
  t_oracle_s?: number;
  oracle_threads?: number;
  /** The oracle cannot run this at all: no comparison with it, every other speed rule holds. */
  no_oracle_time?: string;
  waits_for?: string[];
  problems?: Problem[];
  suggestions?: Suggestion[];
  question?: Question;
  resource_logs?: ResourceLogEntry[];
}

/** What could be better and holds nothing up: it goes to the ledger. */
export interface Suggestion {
  title: string;
  where: string;
  /** What is wrong today, and what to do instead. */
  change: string;
  /** Something wrong that the target branch already has. */
  fault?: boolean;
}

/** What must be fixed before a branch may merge: it does not do what the item asks, or something that worked no longer does. Without evidence it does not count. */
export interface Problem {
  title: string;
  kind: "acceptance" | "broken";
  where: string;
  evidence: string;
  expected: string;
}

/** What the agent that settled a merge says. */
export interface Merged {
  status: "green" | "red" | "blocked";
  summary: string;
  /** How much has to be checked again now, and why that is enough. */
  rerun: "nothing" | "quick" | "affected" | "all";
  why: string;
  /** The target branch has the same fault without this branch. */
  elsewhere?: boolean;
  head_sha?: string;
}

/** Who broke the target branch, by the agent that looked. */
export interface Culprits {
  /** branches: merged ones. machine: nothing is wrong with the code. older: the fault was there before all of them. */
  cause: "branches" | "machine" | "older";
  summary: string;
  culprits: { slug: string; tests?: string[]; why: string }[];
}

export interface Census {
  gaps_remaining: number;
  items: Item[];
  summary: string;
  briefs?: BriefChange[];
}

export interface Deliver {
  status: string;
  summary: string;
  merged: string[];
  failed: string[];
  reasons?: { slug: string; why: string }[];
  head?: string;
  prs?: string[];
}

export interface Retro {
  summary: string;
  findings: { key: string; detail: string; count: number }[];
  proposal?: { finding: string; fix: string; title: string; files?: string; acceptance: string };
  regressions?: string[];
}

/** What the chief of staff answers (./chief.ts): what it learnt, the levers it pulls, and its report. */
export interface Steering extends Retro {
  /** Why it pulled the levers it pulled. */
  why?: string;
  report?: string;
  shares?: { area: string; share: number }[];
  first?: string[];
  hold_new?: boolean;
  advice?: NewAdvice;
  change?: Omit<NewAdvice, "text"> & { reason: string; effect: string };
  drop_advice?: number[];
  effort?: Wanted["effort"];
  rounds?: Wanted["rounds"];
  items?: Item[];
  areas?: { id: string; name: string; from: string; items: string[] }[];
  words?: { area: string; text: string }[];
  briefs?: BriefChange[];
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
  /** null: no answer. */
  impl?: Stage | null;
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
  /** How often its merge was settled by an agent. */
  merges?: number;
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
