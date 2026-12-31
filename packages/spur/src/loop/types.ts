/**
 * What agents answer (their schemas are in ./schemas.ts) and what the loop
 * keeps about an item. An answer is checked against its schema by the engine,
 * and only `required` fields are sure to be there.
 */
import type { Worker } from "../core/engine.js";
import type { Speed } from "../facts.js";
import type { BriefChange } from "./briefs.js";
import type { Pass } from "./calls.js";
import type { Handover } from "./handover.js";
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
  /** false: what to change is clear from the item and the code, and the worker who writes begins at once, without a theory. Unsaid: the lead of its area says it (./lead.ts). */
  theory?: boolean;
  /** The existing files it edits, where that is known without a theory. */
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

/** How an item goes on that could not by itself: what an agent that had no part in it says. */
export interface Decision {
  /** `accept`: verified work is merged as it is. */
  decision: "go_on" | "accept" | "give_up";
  text: string;
}

/** What a lead says about one matter (./lead.ts). */
export interface Ruling {
  decision: "go_on" | "redo" | "accept" | "give_up";
  text: string;
  theory?: boolean;
  touches?: string[];
  waits_for?: string[];
  /** Problems of a review that are not repaired, by their title. */
  refused?: { title: string; why: string }[];
  /** Faults that the target branch has too and this item repairs all the same, by their title. */
  take?: string[];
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
  /** All else of the step is done, committed and green: what is asked about must not cost the item its attempt. */
  rest_done?: boolean;
}

export interface Backend {
  name: string;
  toolchain: boolean;
  device: boolean;
  remote?: boolean;
  build?: string;
  test?: string;
  notes?: string;
}

export interface Boot {
  status: string;
  summary: string;
  branch: string;
  backends: Backend[];
}

export interface Research {
  status: "ok" | "blocked";
  algorithm: string;
  oracle_files: string;
  plan: string;
  complexity?: string;
  optimizations?: string;
  backend_design?: string;
  pin_command?: string;
  touches?: string[];
  rewrites?: string[];
  changes?: string[];
  /** Prerequisite item slugs discovered during Research that must be merged before this item can be implemented. */
  waits_for?: string[];
  risks?: string;
  /** What the lead of the area says to whoever writes it. */
  lead?: string;
  handover?: Handover;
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

/** What Implement, Port and Repair answer. */
export interface Stage {
  status: "green" | "red" | "blocked";
  summary: string;
  worktree_path?: string;
  branch?: string;
  head_sha?: string;
  build_command?: string;
  test_commands?: string;
  /** The user documentation it changed, or why none. */
  docs?: string;
  /** The benchmark as timed at head_sha. */
  backends?: BackendResult[];
  t_oracle_s?: number;
  oracle_threads?: number;
  /** Not green because of something elsewhere: slugs of other items, or OWNER. */
  waits_for?: string[];
  /** Stopped by what stopped the attempt before it. */
  same_obstacle?: boolean;
  question?: Question;
  handover?: Handover;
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

export interface Verify {
  /** What could be better, from a verifier that also read the whole branch. */
  suggestions?: Suggestion[];
  status: "green" | "red" | "blocked";
  summary: string;
  test_commands: string;
  backends: BackendResult[];
  head_sha?: string;
  evidence?: Evidence[];
  negative_control?: { command: string; broke: string; failed: boolean };
  gates_weakened?: string;
  irreversible?: string;
  tolerance?: string;
  t_oracle_s?: number;
  oracle_threads?: number;
  /** The oracle cannot run this at all: no comparison with it, every other speed rule holds. */
  no_oracle_time?: string;
  waits_for?: string[];
  /** What must be fixed in what changed since the review. */
  problems?: Problem[];
  perf_exempt?: boolean;
  perf_exempt_reason?: string;
  resource_logs?: ResourceLogEntry[];
}

export interface Suggestion {
  title: string;
  /** fault: something wrong the target branch already has. */
  area: "architecture" | "performance" | "fault";
  when: "now" | "later";
  where: string;
  problem: string;
  change: string;
  benefit: string;
  not_taken?: string;
}

/** What must be fixed before a branch may merge. Without evidence it does not count. */
export interface Problem {
  title: string;
  kind: "bug" | "gate" | "rule" | "docs";
  where: string;
  evidence: string;
  expected: string;
  /** The target branch has it too: it goes to the ledger and holds nobody up. */
  pre_existing?: boolean;
}

export interface Review {
  summary: string;
  head_sha?: string;
  problems?: Problem[];
  suggestions: Suggestion[];
}

/** The check of a repair: only the problems it was for and what it changed. */
export interface Recheck {
  status: "green" | "red" | "blocked";
  summary: string;
  problems: Problem[];
  head_sha?: string;
  evidence?: Evidence[];
  /** Timed again when the repair could change the speed. */
  t_oracle_s?: number;
  oracle_threads?: number;
  backends?: BackendResult[];
  /** The repair changed behaviour or much code: verify the whole branch again. */
  full_check: boolean;
  resource_logs?: ResourceLogEntry[];
}

export interface Optimize {
  status: "green" | "red" | "blocked";
  summary: string;
  committed: boolean;
  commit?: string;
  backend?: string;
  t_before_s?: number;
  t_after_s?: number;
  /** The oracle and the backend, timed in the same job as the two times above. */
  t_oracle_s?: number;
  oracle_threads?: number;
  threads?: number;
  accuracy_ok?: boolean;
  waits_for?: string[];
  question?: Question;
  handover?: Handover;
  resource_logs?: ResourceLogEntry[];
}

export interface Simplify {
  status: "green" | "red" | "blocked";
  summary: string;
  test_commands?: string;
  head_sha?: string;
  no_oracle_time?: string;
  question?: Question;
  handover?: Handover;
  review?: { title: string; taken: boolean; why: string }[];
  t_oracle_s?: number;
  oracle_threads?: number;
  backends?: BackendResult[];
  resource_logs?: ResourceLogEntry[];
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

/** What the agent that keeps the ledger answers. */
export interface Booked {
  status: string;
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
  /** The times were not taken alike: take them again, the code is not at fault. */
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

/** An unfinished item's next attempt: the branch it goes on with and what stopped the last one. */
export interface Retry {
  branch: string;
  worktree?: string;
  why: string;
  attempt: number;
  /** Its merge was taken out of the target branch again: without a new commit there is nothing to merge. */
  reverted?: boolean;
  /** How often this attempt was set aside for another item: its steps are asked anew after each. */
  waited?: number;
  /** Rounds of work on its speed in all attempts so far. */
  tuned?: number;
  /** The last attempt was right and only too slow: this one works on the speed alone. */
  tune?: Tune;
  /** The last attempt was verified and its lead asks for something more before the merge: this one does that, and only that is checked. */
  amend?: Omit<Tune, "speed"> & Pick<Work, "speed" | "author" | "reviewed" | "refused">;
}

/** A verified branch that missed the speed gate, and what was found about it. */
export interface Tune extends Pick<Work, "evidence" | "checked" | "faults"> {
  impl: Stage;
  /** With the newest times. */
  verify: Verify;
  speed: Gate;
}

/** What an item waits for that needs a decision. Nobody is asked: an agent that had no part in it decides (./lifecycle.ts). */
export const OWNER = "owner";

export const DECIDED = " DECIDED by an independent agent: ";
/** The attempt goes on with what was decided. */
export const decided = (retry: Retry, text: string): Retry => ({ ...retry, why: `${retry.why}${DECIDED}${text}` });

/** Everything the steps of one attempt at an item have found so far. */
export interface Work {
  /** Where this walk through the steps stands in the journal (calls.ts). */
  pass?: Pass;
  item: Item;
  retry?: Retry;
  required: string[];
  research: Research | null;
  impl?: Stage | null;
  ports?: { backend: string; result: Stage | null }[];
  verify?: Verify | null;
  fault?: string;
  /** Who wrote the code last: a repair goes on in that conversation. */
  author?: Worker;
  /** What the author said of the last repair. */
  mended?: string;
  /** Repair rounds used on code, by whatever check asked for them. */
  repairs?: number;
  /** Of these, the rounds on what a check of the branch found, its speed aside: they are what the item has only so many of. */
  fixes?: number;
  /** Its rounds are used up: the item is skipped. */
  spent?: boolean;
  /** Its tests pass and these problems of a review are still there. */
  unresolved?: Problem[];
  /** Found by the review and said to be repaired: the verification looks at them again. */
  carried?: Problem[];
  /** What the reviewer said of the branch as a whole. */
  reviewed?: string;
  /** Problems of a review that the lead refused, with the reason. */
  refused?: { title: string; why: string }[];
  /** Its lead did not accept the merge and asks for something more. */
  sentBack?: boolean;
  /** How the lead wants the problems repaired that are open now. */
  guidance?: string;
  /** Suggestions the branch did not take, with the reason. */
  left?: Suggestion[];
  /** Rounds of work on its speed, those of earlier attempts included. */
  tuned?: number;
  /** How often each problem, by title, was worked on. */
  tried?: Record<string, number>;
  /** The last commit somebody other than its author checked. */
  checked?: string;
  /** Faults of the target branch itself, met on the way. */
  faults?: Suggestion[];
  /** Verified in an earlier run: only its merge is left. */
  earlier?: boolean;
  suggestions?: Suggestion[];
  rounds?: { round: number; kept: boolean; note: string }[];
  untried?: Suggestion[];
  /** What a blocked Optimize waits for. */
  waits?: string[];
  simplify?: Simplify | null;
  /** The verification with the newest times: what `speed` was judged from. */
  timed?: Verify;
  speed?: Gate;
  followUps?: Suggestion[];
  evidence?: Evidence[];
  crashed?: string;
}

/** An item on its way through the loop. */
export interface Task {
  item: Item;
  /** The census round that found it. */
  round: number;
  /** The files its plan edits, and those of them it restructures; its real diff is added once there is one. */
  touches: string[];
  rewrites: string[];
  /** Existing functions it changes, as path#name: two items that change the same one go one after the other. */
  changes?: string[];
  /** How often its merge was settled by an agent. */
  merges?: number;
  retry?: Retry;
  /** What its research found; set once it may be written. */
  work?: Work;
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
  /** What each optimize round came to. */
  optimize?: string[];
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
  research?: string;
  implement?: string;
  verify?: string;
  rounds?: string[];
  follow_ups?: Suggestion[];
  worktree?: string;
}
