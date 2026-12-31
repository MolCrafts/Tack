/**
 * What a merged item costs, step by step, in agent time and tokens, and how
 * much of all agent time was cut off or spent on work that had to be done
 * again. Read from the run's agent calls and those of the runs it carries on;
 * nothing is stored.
 */
import { stepOf } from "./footage.js";
import { ITEM_STEPS } from "./progress.js";
import type { RunAgent, RunView } from "./runs.js";
import { mergesOf, minutesOf, type Span, spansOf, sum } from "./stats.js";

/** `cut`: its agent was stopped or gave no answer, and another one did it over. `slow` and `failed`: a further attempt at the item. `repair`: repairs and the checks after them. */
export type Spent = "first" | "cut" | "slow" | "failed" | "repair";

const threadOf = (agent: RunAgent): string => agent.conversation ?? agent.childId;

function kindOf(agent: RunAgent, last: ReadonlyMap<string, RunAgent>): Spent {
  const { item, label, outcome, phase, redo } = agent;
  // A conversation that went on later lost nothing.
  if ((outcome === "cancelled" || outcome === "failed") && last.get(threadOf(agent)) === agent) return "cut";
  if (item === undefined || !ITEM_STEPS.includes(phase!)) return "first";
  if (redo !== undefined) return redo;
  // The same step after a word of the lead ends in -a1.
  const step = label.replace(/-a\d+$/, "");
  return step.startsWith("repair-") || (phase === "Review" && step !== `review-${item}`) ? "repair" : "first";
}

export function cost(chain: readonly RunView[], now: number = Date.now()) {
  const calls = chain.flatMap((run) => spansOf(run, now));
  const last = new Map(calls.map(({ agent }) => [threadOf(agent), agent]));
  const kinds = Map.groupBy(calls, ({ agent }) => kindOf(agent, last));
  const spent = (kind: Spent) => minutesOf(kinds.get(kind) ?? []);

  const merged = mergesOf(chain);
  const cut = new Set(kinds.get("cut"));
  const own = calls.filter((call) => merged.has(call.agent.item!) && !cut.has(call));
  const tokens = (of: readonly Span[], key: "input" | "cached" | "output") => sum(of, ({ agent }) => agent.tokens?.[key] ?? 0);
  // The merge is the last step of an item.
  const steps = [...ITEM_STEPS, "Deliver"].flatMap((phase) => {
    const of = own.filter(({ agent }) => agent.phase === phase);
    return of.length === 0 ? [] : [{ step: stepOf(phase), minutes: minutesOf(of) / merged.size, tokens: (tokens(of, "input") + tokens(of, "output")) / merged.size }];
  });
  return {
    /** Merged items the averages are over. */
    items: merged.size,
    /** Per merged item: every attempt at it, without what was cut off, which also counted no tokens. */
    minutes: sum(steps, (one) => one.minutes),
    tokens: sum(steps, (one) => one.tokens),
    /** The share of the tokens read that came from the cache. */
    cached: tokens(own, "cached") / (tokens(own, "input") || 1),
    steps,
    /** All agent time of the run, in minutes. */
    spent: { first: spent("first"), cut: spent("cut"), slow: spent("slow"), failed: spent("failed"), repair: spent("repair") } satisfies Record<Spent, number>,
  };
}
