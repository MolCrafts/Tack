/**
 * How far a spur run has come, from its facts (./facts.ts) and its agent
 * calls. Nothing here is stored; the Spur views and the progress samples
 * the recorder writes for molab both come from this.
 *
 * Every phase of the run gets its progress. The item steps count the items
 * through that step, over every item the run took; the others count calls.
 */
import { type ItemFact, noFacts, RESTS } from "./facts.js";
import { isPipeline, type RunAgent, type RunView } from "./runs.js";

export type PhaseStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface PhaseProgress {
  phase: string;
  /** The census round the run was in; 0 for what happens once per run. */
  wave: number;
  current: number;
  total: number;
  unit: "items" | "calls" | "steps";
  status: PhaseStatus;
  startedAt?: string;
  /** Set once nothing in this phase is still running. */
  endedAt?: string;
}

export interface ItemProgress extends Omit<ItemFact, "state"> {
  /** `unfinished`: the run ended before the item did. */
  state: ItemFact["state"] | "unfinished";
  /** The steps the item is through in this attempt. */
  through: string[];
}

export interface RunProgress {
  /** The last census round. */
  wave: number;
  maxWaves?: number;
  backends: { name: string; where: string }[];
  phases: PhaseProgress[];
  items: ItemProgress[];
}

/** The steps every item goes through, in order. */
export const ITEM_STEPS: readonly string[] = ["Research", "Implement", "Port", "Review", "Simplify", "Optimize", "Verify"];
/** Steps an item may take again (another backend, another round): only a later step says it is through. */
const REPEATED = new Set(["Port", "Verify", "Review", "Optimize"]);
/** Runs of before had a phase Verifier. */
const ONCE = new Set(["Bootstrap", "Verifier"]);
const OVER: ReadonlySet<ItemFact["state"]> = new Set(["merged", "handed_over", "blocked"]);

function span(calls: readonly RunAgent[]): Pick<PhaseProgress, "startedAt" | "endedAt"> {
  if (calls.length === 0) return {};
  let [startedAt, endedAt, live] = [calls[0]!.startedAt, "", false];
  for (const call of calls) {
    if (call.startedAt < startedAt) startedAt = call.startedAt;
    if ((call.endedAt ?? call.startedAt) > endedAt) endedAt = call.endedAt ?? call.startedAt;
    live ||= call.outcome === "running";
  }
  return live ? { startedAt } : { startedAt, endedAt };
}

function statusOf(run: Pick<RunView, "status">, calls: readonly RunAgent[], current: number, total: number): PhaseStatus {
  const live = calls.some((c) => c.outcome === "running");
  if (run.status === "running") return live ? "running" : total > 0 && current >= total ? "completed" : "pending";
  if (live) return run.status === "completed" ? "completed" : "failed";
  return total > 0 && current >= total ? "completed" : "skipped";
}

/** The steps an item is through: all of them when it rests, else those before the step its latest calls are at. */
function through(item: ItemFact, calls: readonly RunAgent[]): string[] {
  if (RESTS.has(item.state)) return [...ITEM_STEPS];
  const own = calls.filter((call) => item.state === "queued" || call.startedAt >= item.since);
  const at = Math.max(-1, ...own.map((call) => ITEM_STEPS.indexOf(call.phase ?? "")));
  // Only what is researched is written, and what goes on from a branch was researched before.
  const least = item.state === "writing" ? 1 : 0;
  if (at === -1) return ITEM_STEPS.slice(0, least);
  const done = !REPEATED.has(ITEM_STEPS[at]!) && own.every((call) => call.phase !== ITEM_STEPS[at] || call.outcome !== "running");
  return ITEM_STEPS.slice(0, Math.max(least, done ? at + 1 : at));
}

/** A pipeline goes through its phases once, one after the other. */
function pipelineProgress(run: Pick<RunView, "phases" | "lines" | "status">): RunProgress {
  const entered = run.lines.filter((l) => l.kind === "phase");
  const phases = run.phases.map(({ title }): PhaseProgress => {
    const index = entered.findLastIndex((l) => l.text === title);
    const at = entered[index];
    const last = index === entered.length - 1;
    let status: PhaseStatus;
    if (!at) status = run.status === "running" ? "pending" : "skipped";
    else if (!last || run.status === "completed") status = "completed";
    else if (run.status === "running") status = "running";
    else status = run.status === "cancelled" ? "skipped" : "failed";
    return { phase: title, wave: 0, current: status === "completed" ? 1 : 0, total: 1, unit: "steps", status, ...(at && { startedAt: at.at, endedAt: entered[index + 1]?.at }) };
  });
  return { wave: 0, backends: [], phases, items: [] };
}

export function runProgress(run: Pick<RunView, "phases" | "agents" | "lines" | "status" | "facts" | "saved">): RunProgress {
  if (isPipeline(run)) return pipelineProgress(run);
  const { backends, maxRounds, round, items: known } = run.facts ?? noFacts();
  const byItem = Map.groupBy(run.agents, (agent) => agent.item);
  const byPhase = Map.groupBy(run.agents, (agent) => agent.phase);
  const items = Object.values(known).map((item): ItemProgress => ({
    ...item,
    state: run.status === "running" || OVER.has(item.state) ? item.state : "unfinished",
    through: through(item, byItem.get(item.slug) ?? []),
  }));

  const phases = run.phases.map(({ title }): PhaseProgress => {
    const calls = byPhase.get(title) ?? [];
    const ended = calls.filter((c) => c.outcome !== "running").length;
    const base = { phase: title, wave: ONCE.has(title) ? 0 : round, ...span(calls) };
    if (ITEM_STEPS.includes(title)) {
      const current = items.filter((item) => item.through.includes(title)).length;
      return { ...base, current, total: items.length, unit: "items", status: statusOf(run, calls, current, items.length) };
    }
    const [current, total] = ONCE.has(title) ? [Math.min(ended, 1), 1] : [ended, calls.length];
    return { ...base, current, total, unit: "calls", status: statusOf(run, calls, current, total) };
  });

  return { wave: round, ...(maxRounds !== undefined && { maxWaves: maxRounds }), backends, phases, items };
}
