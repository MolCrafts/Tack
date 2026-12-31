/**
 * One agent call of the loop: it waits for a place, is written to the journal,
 * and is asked again when nobody answered. An agent that dies says something
 * about the service, nothing about the item.
 */
import type { AgentProfile } from "@tack/devkit";
import type { AgentCall } from "../core/engine.js";
import type { Effort } from "../core/effort.js";
import { FatalRunError, isFatalMessage } from "./errors.js";
import type { Journal, Kept } from "./journal.js";
import { type Places, rankOf } from "./places.js";
import type { Traffic } from "./throttle.js";

/** One walk through the steps of an item: the place in the journal of the last answer it used. */
export interface Pass {
  at: number;
}

type Request = Omit<AgentCall, "prompt">;
/** `reuse` says whether an answer of an earlier part of the run still counts; without it, it does. */
export type Ask = <T>(prompt: string, call: Request, key: string, pass?: Pass, reuse?: (kept: T) => boolean) => Promise<T | null>;

export interface CallsDeps {
  call(request: AgentCall): Promise<unknown>;
  places: Places;
  journal: Journal;
  log(message: string): void;
  /** Waits; rejects when the run is cancelled or its environment broke. */
  wait(ms: number): Promise<void>;
  signal: AbortSignal;
  /** How hard this agent is to think; undefined: as the run's args say. */
  effort(label: string, phase: string): Effort | undefined;
  /** An item's step finds no free place and waits for one. */
  queued(slug: string, phase: string): void;
  /** Whether this item goes before all others: the target branch is red until it is done. */
  first(slug: string): boolean;
  /** The environment broke: no other attempt would do better. */
  onFatal(error: FatalRunError): void;
}

export const CUT_OFF =
  "TAKEN OVER: an earlier agent on this very step was cut off before it could answer. Look first at what it left (does the branch or worktree exist already? git status and git log there, its files under EVIDENCE, compute jobs under its request keys), keep what is right, finish only what is missing, and never start over what is done. ";

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const firstLine = (error: unknown): string => textOf(error).split("\n")[0]!;

const TRIES = 2;
const PAUSE = 30_000;
export const LONGEST_PAUSE = 15 * 60_000;
const pause = (doublings: number): number => Math.min(PAUSE * 2 ** doublings, LONGEST_PAUSE);
/** Tries at a step the run cannot do without, with growing pauses: they outlast an outage of about three quarters of an hour. */
export const PATIENCE = 8;
/** The host takes fewer agents than the run was given; a used-up quota of the provider is something else. */
const HOST_FULL = /\b(?:subagent limit reached|active child limit)\b/i;

export class Calls {
  /** Calls made, those of the run this one carries on included. */
  used: number;
  /** Calls without an answer since the last one that had one: the service is down when it keeps growing. */
  silent = 0;
  /** Calls that had an answer, and those that had none. */
  finished = 0;
  private lost = 0;

  constructor(private readonly deps: CallsDeps) {
    this.used = deps.journal.past().calls;
  }

  /** For a provider that does not say how its model requests went. */
  traffic(): Traffic {
    return { served: this.finished, lost: this.lost };
  }

  /** A step whose answer is kept under `key`: asked again when it gave none, and null when it still gives none. In a `pass`, an answer older than the one before it judged other code and does not count. */
  readonly step: Ask = async <T>(prompt: string, call: Request, key: string, pass?: Pass, reuse: (kept: T) => boolean = () => true): Promise<T | null> => {
    const { journal, places, wait } = this.deps;
    const use = ({ value, at }: Kept): T => {
      if (pass !== undefined) pass.at = at;
      return value as T;
    };
    const kept = journal.answer(key);
    if (kept !== undefined && kept.at > (pass?.at ?? -1) && reuse(kept.value as T)) return use(kept);
    for (let tried = 1; ; tried += 1) {
      // A conversation that gave no answer is not opened again: the prompt says all that a new agent needs.
      const resume = journal.cutOffWorker(key) ?? (tried === 1 ? call.resume : undefined);
      const answer = await this.serve<T>(journal.cutOff(key) ? CUT_OFF + prompt : prompt, { ...call, resume }, key);
      if (answer !== null) {
        journal.write({ e: "answer", key, value: answer });
        return use(journal.answer(key)!);
      }
      if (tried === TRIES) return null;
      // One dead agent is asked again soon; when they all die, the run holds its breath.
      await wait(pause(Math.floor(this.silent / Math.max(places.size, 4))));
    }
  };

  /** Asks until there is an answer; null when there is still none after PATIENCE tries. */
  async insist<T>(ask: () => Promise<T | null>): Promise<T | null> {
    for (let tried = 1; ; tried += 1) {
      const answer = await ask();
      if (answer !== null || tried === PATIENCE) return answer;
      await this.rest(tried);
    }
  }

  /** The pause after so many tries in a row that gave nothing. */
  readonly rest = (lost: number): Promise<void> => this.deps.wait(pause(lost - 1));

  /** One agent, asked once it has a place; null when it broke off or had no answer. */
  readonly serve = async <T>(prompt: string, call: Request, key = call.label): Promise<T | null> => {
    const { places, journal, signal, log } = this.deps;
    const { label, phase, item } = call;
    const rank = item !== undefined && this.deps.first(item) ? -1 : rankOf(phase);
    for (;;) {
      if (places.free === 0 && item !== undefined) this.deps.queued(item, phase);
      const asked = Date.now();
      await places.take(rank);
      const from = Date.now();
      let answer: T | null = null;
      let begun = false;
      let profile: AgentProfile | undefined;
      try {
        signal.throwIfAborted();
        begun = true;
        this.used += 1;
        journal.write({ e: "begin", key });
        // What the lead said of this item goes before what holds for the whole step.
        const effort = call.effort ?? this.deps.effort(label, phase);
        answer = ((await this.deps.call({ ...call, prompt, effort, started: (worker) => journal.write({ e: "agent", key, worker }), profiled: (one) => (profile = one) })) ?? null) as T | null;
        // An answer that came in as the run was cut off is an answer: it is kept, and the step is not asked again.
        if (answer === null) signal.throwIfAborted();
        return answer;
      } catch (error) {
        signal.throwIfAborted();
        if (!HOST_FULL.test(textOf(error))) {
          log(`${label} broke off: ${firstLine(error)}`);
          if (!isFatalMessage(textOf(error))) return null;
          const fatal = new FatalRunError(textOf(error), { cause: error });
          this.deps.onFatal(fatal);
          throw fatal;
        }
        this.used -= 1;
        begun = false;
        journal.write({ e: "refused", key });
        // A chief change only uses spare capacity.
        if (call.cwd !== undefined) return null;
      } finally {
        places.give();
        if (begun) {
          this.silent = answer === null ? this.silent + 1 : 0;
          if (answer === null) this.lost += 1;
          else this.finished += 1;
          journal.write({ e: "spent", key, label, phase, item, answered: answer !== null, ms: Date.now() - from, waitMs: from - asked, prompt: prompt.length, profile });
        }
      }
      await this.deps.wait(1_000);
    }
  };
}
