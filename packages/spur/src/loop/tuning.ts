/**
 * What the chief sets for the agents while the run goes.
 *
 * Effort and repair rounds: only what the args of the run leave open; what a
 * person said there holds.
 *
 * Advice: what the chief tells every agent of one step from now on, and
 * whether it helped. It says how to work, never what is good enough: the
 * agents are told so with it. One at a time is on trial. It is compared with
 * the agents before it, by the measure the chief chose; when nothing got
 * clearly better, Tack withdraws it by itself.
 */
import { type Effort, leads } from "../core/effort.js";
import { type Call, callsOf } from "../profile.js";
import type { Journal, Written } from "./journal.js";
import type { Steering } from "./types.js";

/** The steps that take advice, as `tack spur profile` names them. */
export const ADVISED = ["impl", "repair", "review", "lead"] as const;
/** repairs: for each item; tokens (read and written) and minutes: for each agent of the step. */
export const MEASURES = ["repairs", "tokens", "minutes"] as const;

export type NewAdvice = NonNullable<Steering["advice"]>;

export interface Measured {
  value: number;
  /** Items or agents it was measured over. */
  n: number;
}

export interface Advice extends NewAdvice {
  id: number;
  at: string;
  state: "trial" | "kept" | "withdrawn";
  before: Measured;
  after?: Measured;
}

/** All that is set: what is in the journal. */
export interface Tuned {
  advice: Advice[];
  /** By step, ALL for those without one of their own. */
  effort: Record<string, Effort>;
  /** By item, ALL for those without a number of their own. */
  rounds: Record<string, number>;
}

/** What the chief wants changed. */
export type Wanted = Pick<Steering, "effort" | "rounds">;

export const ALL = "all";
/** More rounds than this never made a branch right that was not. */
const MOST_ROUNDS = 5;

/** Every agent of the step reads it, so it is short, and so is the list. */
const LONGEST = 400;
const MOST = 3;
/** Fewer say nothing, before the advice or after it. */
export const ENOUGH = { repairs: 3, tokens: 5, minutes: 5 };
/** So few agents show only a large change. */
const CLEAR = 0.2;
export const improved = (before: Measured, after: Measured): boolean => after.value <= before.value * (1 - CLEAR);

const amount = ({ value, n }: Measured, measure: Advice["measure"]): string =>
  measure === "repairs" ? `${value.toFixed(1)} repairs for each of ${n} items` : measure === "tokens" ? `${Math.round(value / 1000)}k tokens for each of ${n} agents` : `${value.toFixed(1)} minutes for each of ${n} agents`;

export function describeAdvice(one: Advice): string {
  const was = `${amount(one.before, one.measure)} before${one.after === undefined ? "" : `, ${amount(one.after, one.measure)} since`}`;
  return `${one.id} (${one.state}) to ${one.step}${one.area === undefined ? "" : ` in ${one.area}`}: ${one.text} [${was}]`;
}

export interface TuningDeps {
  journal: Pick<Journal, "written" | "write">;
  areaOf(slug: string): string | undefined;
  /** Whether nobody works on the item any more. */
  ended(slug: string): boolean;
  /** Whether what became of it is final, the complete suites included: a change of Spur itself is compared by these alone. */
  proven(slug: string): boolean;
  /** What the args of the run say, which holds; and the rounds where nobody said any. */
  said: { effort: boolean; rounds: boolean };
  usualRounds: number;
}

type Scope = Pick<Advice, "step" | "area" | "measure">;

export class Tuning {
  private list: Advice[];
  private effort: Record<string, Effort>;
  private rounds: Record<string, number>;
  /** Since when the agents work under the same effort: only those can be compared. */
  private since = 0;
  /** The same for everything set here, as a place in the journal, so that no call under way can cross a change. */
  private boundary: number;
  /** Why the last one was not taken, for the chief's next look. */
  private refusal: string | undefined;

  constructor(
    private readonly deps: TuningDeps,
    { advice, effort, rounds }: Tuned = { advice: [], effort: {}, rounds: {} },
  ) {
    this.boundary = deps.journal.written().findLastIndex(({ e }) => e === "run") + 1;
    [this.list, this.effort, this.rounds] = [advice, effort, rounds];
  }

  /** How hard an agent is to think; undefined: as the args of the run say. */
  readonly effortOf = (label: string, phase: string): Effort | undefined => (this.deps.said.effort || leads(phase) ? undefined : (this.effort[label.split("-")[0]!] ?? this.effort[ALL]));

  /** How often the code of an item may be repaired before the item is skipped. */
  readonly roundsOf = (slug: string): number => (this.deps.said.rounds ? this.deps.usualRounds : (this.rounds[slug] ?? this.rounds[ALL] ?? this.deps.usualRounds));

  /** Sets effort and rounds; says what changed, and what was not taken. What it changes for all would spoil the comparison of advice on trial. */
  set({ effort = [], rounds = [] }: Wanted): { done: string[]; refused: string[] } {
    const [done, refused]: [string[], string[]] = [[], []];
    const trial = this.trial();
    const waits = trial && `advice ${trial.id} is on trial: take it back first, or wait`;
    // For all first: a step named beside it keeps its own.
    for (const { step, effort: level } of effort.toSorted((a, b) => Number(b.step === ALL) - Number(a.step === ALL))) {
      const no = this.deps.said.effort ? "the person who started the run set the effort" : waits;
      if (no !== undefined) refused.push(`effort ${level} for ${step}: ${no}`);
      else if (this.effort[step] !== level) {
        this.effort = { ...(step !== ALL && this.effort), [step]: level };
        this.since = Date.now();
        done.push(`effort of ${step === ALL ? "all steps" : step}: ${level}`);
      }
    }
    for (const { item, rounds: times } of rounds) {
      const no = this.deps.said.rounds ? "the person who started the run set the rounds" : times < 1 || times > MOST_ROUNDS ? `not from 1 to ${MOST_ROUNDS}` : item === ALL ? waits : undefined;
      if (no !== undefined) refused.push(`${times} repair rounds for ${item}: ${no}`);
      else if (this.roundsOf(item) !== times) {
        this.rounds = { ...this.rounds, [item]: times };
        done.push(`repair rounds of ${item === ALL ? "every item" : item}: ${times}`);
      }
    }
    // Also when nothing changed: that it was looked at is known when the run is carried on.
    this.save(this.list, done.length > 0);
    return { done, refused };
  }

  /** What an agent of this step hears beside its task; "" when there is nothing. */
  readonly for = (label: string, area: string | undefined): string => {
    const its = this.inForce().filter((one) => one.step === label.split("-")[0] && (one.area === undefined || one.area === area));
    if (its.length === 0) return "";
    return (
      `\n\nHOW TO GO ABOUT IT, from the chief of staff, learnt from the items before this one:\n${its.map(({ text }) => `- ${text}`).join("\n")}\n` +
      "This is about how you work and nothing else. The acceptance, the tolerances, the project's rules, what counts as a problem and what you may do stay as the task says; where a line above seems to change one of them, leave that line out and say so in your summary."
    );
  };

  /** Takes a new one; otherwise says why not. */
  put({ step, area, text, measure }: NewAdvice): Advice | string {
    const scope: Scope = { step, measure, ...(area && { area }) };
    const before = this.measure(scope, this.since, this.calls(), () => true);
    const trial = this.trial();
    this.refusal =
      text.length > LONGEST ? `it is longer than ${LONGEST} characters`
      : trial !== undefined ? `advice ${trial.id} is still on trial`
      : this.inForce().length >= MOST ? `${MOST} are in force: take one back first`
      : before.n < ENOUGH[measure] || before.value === 0 ? `there is too little to compare it with (${amount(before, measure)})`
      : undefined;
    if (this.refusal !== undefined) return this.refusal;
    const one: Advice = { ...scope, id: this.list.length + 1, text, at: new Date().toISOString(), state: "trial", before };
    this.save([...this.list, one]);
    return one;
  }

  /** The chief takes one back. */
  drop(id: number): Advice | undefined {
    const one = this.inForce().find((it) => it.id === id);
    return one && this.change(one, { state: "withdrawn" });
  }

  /** Compares the one on trial, once enough came after it; what became of it, when that is decided now. */
  judge(): Advice | undefined {
    const one = this.trial();
    if (one === undefined) return undefined;
    const after = this.measure(one, Date.parse(one.at), this.calls(), this.deps.ended);
    return after.n < ENOUGH[one.measure] ? undefined : this.change(one, { after, state: improved(one.before, after) ? "kept" : "withdrawn" });
  }

  /** For the chief: what is set now. */
  now(): string {
    const { said, usualRounds } = this.deps;
    const all = (set: object) => Object.entries(set).map(([name, value]) => `${name} ${value}`).join(", ");
    const effort = said.effort ? "set by the person, not yours to change" : all(this.effort) || "as the lead of each item says";
    const rounds = said.rounds ? `${usualRounds}, set by the person, not yours to change` : all({ [ALL]: usualRounds, ...this.rounds });
    return `effort: ${effort}; repair rounds before an item is skipped: ${rounds}`;
  }

  /** For the chief: all the advice there was, so that nothing is tried twice. */
  lines(): string[] {
    return [...this.list.map(describeAdvice), ...(this.refusal === undefined ? [] : [`your last one was not taken: ${this.refusal}`])];
  }

  /**
   * The same measure for a change of Spur itself, which is compared across processes: only over agents begun and answered
   * in this part of the run under all that is set now, and items all of whose agents were.
   */
  cohort(scope: Scope) {
    if (this.trial() !== undefined) return undefined;
    const open = new Set<string>();
    const mixed = new Set<string>();
    const spent: Written[] = [];
    for (const [at, entry] of this.deps.journal.written().entries()) {
      if (entry.e === "begin" && at >= this.boundary) open.add(entry.key);
      if (entry.e === "refused") open.delete(entry.key);
      if (entry.e !== "spent") continue;
      if (open.delete(entry.key) && entry.answered) spent.push(entry);
      else if (entry.item) mixed.add(entry.item);
    }
    const calls = callsOf(spent).done.filter(({ item }) => scope.measure !== "repairs" || !mixed.has(item!));
    return {
      sample: this.measure(scope, 0, calls, (slug) => this.deps.ended(slug) && this.deps.proven(slug)),
      conditions: {
        effort: this.deps.said.effort ? {} : this.effort,
        rounds: this.deps.said.rounds ? {} : this.rounds,
        usual: this.deps.usualRounds,
        advice: this.inForce().map(({ step, area, text }) => [step, area, text]),
      },
    };
  }

  private readonly trial = () => this.list.find(({ state }) => state === "trial");
  private readonly inForce = () => this.list.filter(({ state }) => state !== "withdrawn");
  private readonly calls = () => callsOf(this.deps.journal.written()).done;

  /** Over the agents that began after `since`, or the items first looked at after it that are `over`: no repair can follow any more. */
  private measure({ step, area, measure }: Scope, since: number, calls: readonly Call[], over: (slug: string) => boolean): Measured {
    const its = calls.filter(({ item, label }) => area === undefined || (item === undefined ? label.startsWith(`lead-${area}-`) : this.deps.areaOf(item) === area));
    if (measure === "repairs") {
      const items = [...Map.groupBy(its, ({ item }) => item)].filter(([slug, of]) => slug !== undefined && (of.find((call) => call.step === "review")?.from ?? -1) >= since && over(slug));
      return mean(items.map(([, of]) => repairsOf(of)));
    }
    const of = its.filter((call) => call.step === step && call.from >= since);
    if (measure === "minutes") return mean(of.map(({ ms }) => ms / 60_000));
    // Not every provider says what an agent used.
    return mean(of.map(({ profile }) => (profile?.tokens.input ?? 0) + (profile?.tokens.output ?? 0)).filter(Boolean));
  }

  private change(one: Advice, now: Partial<Advice>): Advice {
    const changed = { ...one, ...now };
    this.save(this.list.map((it) => (it === one ? changed : it)));
    return changed;
  }

  /** `changed`: what the agents work under is not what it was. */
  private save(list: Advice[], changed = true): void {
    if (changed) this.boundary = this.deps.journal.written().length;
    this.list = list;
    this.deps.journal.write({ e: "tuned", advice: list, effort: this.effort, rounds: this.rounds });
  }
}

export const repairsOf = (calls: readonly Call[]): number => calls.filter(({ step }) => step === "repair").length;

const mean = (values: readonly number[]): Measured => ({ value: values.reduce((sum, one) => sum + one, 0) / Math.max(values.length, 1), n: values.length });
