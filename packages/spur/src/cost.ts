/**
 * What a merged item costs, step by step, in agent time and tokens, and how
 * much of all agent time was cut off or spent on work that had to be done
 * again. Read from the run's agent calls and those of the runs it carries on;
 * nothing is stored.
 */
import { mergesOf } from "./pace.js";
import { ITEM_STEPS } from "./progress.js";
import type { RunAgent, RunView } from "./runs.js";

const MIN = 60_000;

/** The steps in the order an item goes through them; the merge is the last. */
const STEPS = [...ITEM_STEPS.map((phase) => ({ phase, step: phase })), { phase: "Deliver", step: "Merge" }];

/** `cut`: its agent was stopped or gave no answer, and another one did it over. `slow` and `failed`: a further attempt at the item. `repair`: repairs and the checks after them. */
export type Spent = "first" | "cut" | "slow" | "failed" | "repair";

export interface StepCost {
  step: string;
  minutes: number;
  tokens: number;
}

export interface Cost {
  /** Merged items the averages are over. */
  items: number;
  /** Per merged item: every attempt at it, without what was cut off, which also counted no tokens. */
  minutes: number;
  tokens: number;
  /** The share of the tokens read that came from the cache. */
  cached: number;
  steps: StepCost[];
  /** All agent time of the run, in minutes. */
  spent: Record<Spent, number>;
}

const threadOf = (agent: RunAgent): string => agent.conversation ?? agent.childId;

function kindOf(agent: RunAgent, last: ReadonlyMap<string, RunAgent>): Spent {
  const { item, label, outcome, phase, redo } = agent;
  // A conversation that went on later lost nothing.
  if ((outcome === "cancelled" || outcome === "failed") && last.get(threadOf(agent)) === agent) return "cut";
  if (item === undefined || !ITEM_STEPS.includes(phase ?? "")) return "first";
  if (redo !== undefined) return redo;
  // The same step after a word of the lead ends in -a1.
  const step = label.replace(/-a\d+$/, "");
  return step.startsWith("repair-") || (phase === "Review" && step !== `review-${item}`) ? "repair" : "first";
}

export function cost(chain: readonly RunView[], now: number = Date.now()): Cost {
  const calls = chain.flatMap((run) => run.agents.map((agent) => ({ agent, minutes: (Date.parse(agent.endedAt ?? run.endedAt ?? new Date(now).toISOString()) - Date.parse(agent.startedAt)) / MIN })));
  const last = new Map(calls.map(({ agent }) => [threadOf(agent), agent]));
  const spent: Cost["spent"] = { first: 0, cut: 0, slow: 0, failed: 0, repair: 0 };
  const kinds = new Map(calls.map(({ agent }) => [agent, kindOf(agent, last)]));
  for (const { agent, minutes } of calls) spent[kinds.get(agent)!] += minutes;

  const merged = mergesOf(chain);
  const own = calls.filter(({ agent }) => agent.item !== undefined && merged.has(agent.item) && kinds.get(agent) !== "cut");
  const share = (sum: number) => sum / Math.max(merged.size, 1);
  const read = own.reduce((sum, { agent: { tokens } }) => sum + (tokens?.input ?? 0), 0);
  const steps = STEPS.flatMap(({ phase, step }): StepCost[] => {
    const of = own.filter(({ agent }) => agent.phase === phase);
    if (of.length === 0) return [];
    return [{ step, minutes: share(of.reduce((sum, { minutes }) => sum + minutes, 0)), tokens: share(of.reduce((sum, { agent: { tokens } }) => sum + (tokens === undefined ? 0 : tokens.input + tokens.output), 0)) }];
  });
  return {
    items: merged.size,
    minutes: steps.reduce((sum, one) => sum + one.minutes, 0),
    tokens: steps.reduce((sum, one) => sum + one.tokens, 0),
    cached: read === 0 ? 0 : own.reduce((sum, { agent: { tokens } }) => sum + (tokens?.cached ?? 0), 0) / read,
    steps,
    spent,
  };
}
