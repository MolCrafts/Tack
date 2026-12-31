/**
 * One agent call of the loop: it waits for a place, is written to the journal,
 * and is asked again when nobody answered. An agent that dies says something
 * about the service, nothing about the item.
 */
import type { AgentProfile } from "@tack/devkit";
import type { AgentCall } from "../core/engine.js";
import type { Effort } from "../core/effort.js";
import { classifyError, errorText, FatalRunError } from "./errors.js";
import type { Journal, Kept } from "./journal.js";
import { type Places, rankOf } from "./places.js";

/** One walk through the steps of an item: the place in the journal of the last answer it used. */
export interface Pass {
  at: number;
}

/** `reuse` says whether an answer of an earlier part of the run still counts; without it, it does. */
export type Ask = <T>(prompt: string, call: Omit<AgentCall, "prompt">, key?: string, pass?: Pass, reuse?: (kept: T) => boolean) => Promise<T | null>;

export interface CallsDeps {
  call(request: AgentCall): Promise<unknown>;
  places: Places;
  journal: Journal;
  log(message: string): void;
  /** Waits, and rejects when the run is cancelled. */
  wait(ms: number): Promise<void>;
  signal: AbortSignal;
  /** How hard this agent is to think; undefined: as the run's args say. */
  effort?(label: string, phase: string): Effort | undefined;
  /** An item's step finds no free place and waits for one. */
  queued?(slug: string, phase: string): void;
  /** Whether this item goes before all others: the target branch is red until it is done. */
  first?(slug: string): boolean;
  /** Called immediately on an unrecoverable environment failure (auth, quota, disk full). */
  onFatal?(error: FatalRunError): void;
  /** Returns a promise while the run is paused before launching any new agent call (`undefined` when unpaused). */
  waitIfPaused?(): Promise<void> | undefined;
  /** True when shutting down after currently running steps: holds new step launches until abort. */
  isDraining?(): boolean;
}

export const CUT_OFF =
  "TAKEN OVER: an earlier agent on this very step was cut off before it could answer. Look first at what it left (does the branch or worktree exist already? git status and git log there, its files under EVIDENCE, compute jobs under its request keys), keep what is right, finish only what is missing, and never start over what is done. ";

export const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;

const TRIES = 2;
const PAUSE = 30_000;
export const LONGEST_PAUSE = 15 * 60_000;
/** Tries at a step the run cannot do without, with growing pauses: they outlast an outage of about three quarters of an hour. */
export const PATIENCE = 8;

export class Calls {
  /** Calls made, those of the run this one carries on included. */
  used: number;
  /** Calls without an answer since the last one that had one: the service is down when it keeps growing. */
  silent = 0;
  /** Calls that had an answer. */
  finished = 0;
  /** Per-run fallback traffic counters for non-Codex providers that do not emit `tack/model-request`. */
  private stepServed = 0;
  private stepLost = 0;

  constructor(private readonly deps: CallsDeps) {
    this.used = deps.journal.past().calls;
  }

  /** Per-run step-level traffic snapshot. */
  traffic(): { served: number; lost: number } {
    return { served: this.stepServed, lost: this.stepLost };
  }

  /** A step whose answer is kept under `key`: asked again when it gave none, and null when it still gives none. In a `pass`, an answer older than the one before it judged other code and does not count. */
  readonly step: Ask = async <T>(prompt: string, call: Omit<AgentCall, "prompt">, key?: string, pass?: Pass, reuse: (kept: T) => boolean = () => true): Promise<T | null> => {
    const { journal, log, places, wait } = this.deps;
    if (key === undefined) return this.once<T>(prompt, call, call.label);
    const use = (kept: Kept): T => {
      if (pass !== undefined) pass.at = kept.at;
      return kept.value as T;
    };
    const kept = journal.answer(key);
    if (kept !== undefined && kept.at > (pass?.at ?? -1) && reuse(kept.value as T)) return use(kept);
    for (let tried = 1; ; tried += 1) {
      const text = journal.cutOff(key) ? CUT_OFF + prompt : prompt;
      const resume = journal.cutOffWorker(key);
      // A conversation that gave no answer is not opened again: the prompt says all that a new agent needs.
      const { resume: known, ...rest } = call;
      const goOn = resume ?? (tried === 1 ? known : undefined);
      const answer = await this.once<T>(text, { ...rest, ...(goOn !== undefined && { resume: goOn }) }, key).catch((error: unknown) => {
        this.deps.signal.throwIfAborted();
        if (classifyError(error) === "fatal") {
          const fatal = error instanceof FatalRunError ? error : new FatalRunError(errorText(error), { cause: error });
          log(`${call.label} fatal environment error (stopping run): ${firstLine(fatal)}`);
          this.deps.onFatal?.(fatal);
          throw fatal;
        }
        log(`${call.label} broke off: ${firstLine(error)}`);
        return null;
      });
      if (answer !== null) {
        journal.write({ e: "answer", key, value: answer });
        return use(journal.answer(key)!);
      }
      if (tried >= TRIES) return null;
      // One dead agent is asked again soon; when they all die, the run holds its breath.
      await wait(Math.min(PAUSE * 2 ** Math.floor(this.silent / Math.max(places.size, 4)), LONGEST_PAUSE));
    }
  };

  /** A step that serves the whole run: when it breaks, the run goes on without its answer. */
  readonly serve: Ask = async <T>(prompt: string, call: Omit<AgentCall, "prompt">): Promise<T | null> =>
    this.once<T>(prompt, call, call.label).catch((error: unknown) => {
      this.deps.signal.throwIfAborted();
      if (classifyError(error) === "fatal") {
        const fatal = error instanceof FatalRunError ? error : new FatalRunError(errorText(error), { cause: error });
        this.deps.log(`${call.label} fatal environment error (stopping run): ${firstLine(fatal)}`);
        this.deps.onFatal?.(fatal);
        throw fatal;
      }
      this.deps.log(`${call.label} broke off: ${firstLine(error)}`);
      return null;
    });

  /** Asks until there is an answer; null when there is still none after PATIENCE tries. */
  async insist<T>(ask: () => Promise<T | null>): Promise<T | null> {
    for (let tried = 1; ; tried += 1) {
      const answer = await ask();
      if (answer !== null || tried >= PATIENCE) return answer;
      await this.rest(tried);
    }
  }

  /** The pause after so many tries in a row that gave nothing. */
  readonly rest = (lost: number): Promise<void> => this.deps.wait(Math.min(PAUSE * 2 ** (lost - 1), LONGEST_PAUSE));

  private async once<T>(prompt: string, call: Omit<AgentCall, "prompt">, key: string): Promise<T | null> {
    const { places, journal, signal } = this.deps;
    const rank = call.item !== undefined && this.deps.first?.(call.item) ? -1 : rankOf(call.phase);
    for (;;) {
      const pauseWait = this.deps.waitIfPaused?.();
      if (pauseWait !== undefined) await pauseWait;
      if (this.deps.isDraining?.()) {
        signal.throwIfAborted();
        await new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
        });
      }
      if (places.free === 0 && call.item !== undefined) this.deps.queued?.(call.item, call.phase);
      const asked = Date.now();
      await places.take(rank);
      const from = Date.now();
      let begun = false;
      let answered = false;
      let profile: AgentProfile | undefined;
      try {
        signal.throwIfAborted();
        begun = true;
        this.used += 1;
        journal.write({ e: "begin", key });
        // What the lead said of this item goes before what holds for the whole step.
        const effort = call.effort ?? this.deps.effort?.(call.label, call.phase);
        const answer = ((await this.deps.call({ ...call, prompt, ...(effort !== undefined && { effort }), started: (worker) => journal.write({ e: "agent", key, worker }), profiled: (one) => (profile = one) })) ?? null) as T | null;
        // An answer that came in as the run was cut off is an answer: it is kept, and the step is not asked again.
        if (answer === null) signal.throwIfAborted();
        this.silent = answer === null ? this.silent + 1 : 0;
        if (answer !== null) {
          answered = true;
          this.finished += 1;
          this.stepServed += 1;
        } else this.stepLost += 1;
        return answer;
      } catch (error) {
        // The host takes fewer agents than the run was given: wait and ask again, as in a queue.
        // Match only local subagent concurrency refusal — never provider quota/usage limit errors.
        if (signal.aborted || !/\b(?:subagent limit reached|active child limit)\b/i.test(String(error))) {
          this.silent += 1;
          this.stepLost += 1;
          throw error;
        }
        this.used -= 1;
        begun = false;
        journal.write({ e: "refused", key });
        if (call.cwd !== undefined) return null; // A chief change only uses spare capacity.
      } finally {
        places.give();
        if (begun) {
          const { label, phase, item } = call;
          journal.write({ e: "spent", key, label, phase, ...(item !== undefined && { item }), answered, ms: Date.now() - from, waitMs: from - asked, prompt: prompt.length, ...(profile !== undefined && { profile }) });
        }
      }
      await this.deps.wait(1_000);
    }
  }
}
