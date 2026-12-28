/**
 * Tells @tack/footage how a run stands: the run, its agents with their step
 * and item, and every item's state. The engine's own events carry no item and
 * see each agent of the loop as a run of its own, so the loop's do it.
 */
import { report, type Activity } from "@tack/devkit";
import type { ItemState } from "./facts.js";
import { AGENTS } from "./loop/settings.js";
import type { RunView, WorkflowEvents } from "./runs.js";

/** The steps as a reader follows an item through them; a phase that is none of them is its own step. */
const STEP: Record<string, string> = { Bootstrap: "Setup", Verifier: "Setup", Port: "Implement", Deliver: "Merge", Retro: "Wrap up", Finish: "Wrap up", Ledger: "Wrap up" };
export const stepOf = (phase: string): string => STEP[phase] ?? phase;
/** A run's steps in order, each once. */
export const stepsOf = (phases: readonly { title: string }[]): string[] => [...new Set(phases.map((phase) => stepOf(phase.title)))];

/** Where an item in this state goes next, and whether it ended. */
function standing(state: ItemState, began: boolean): Pick<Activity, "step" | "outcome"> {
  switch (state) {
    case "merged":
      return { step: "Merge", outcome: "ok" };
    case "handed_over":
      return { step: "Handed over", outcome: "ok" };
    case "blocked":
      return { outcome: "failed" };
    case "green":
      return { step: "Merge" };
    case "writing":
      return { step: "Implement" };
    default:
      return { step: began ? "Implement" : "Research" };
  }
}

const OUTCOME = { completed: "ok", failed: "failed", cancelled: "cancelled", error: "failed" } as const;

export function reportRuns(events: WorkflowEvents, runOf: (id: string) => RunView | undefined): void {
  const began = new Set<string>();
  /** A run is known to belong to a session only after its start was announced: said again with its first agent. */
  const say = (info: { id: unknown; meta: { name: string; phases?: { title: string }[] } }): string => {
    const id = String(info.id);
    const saved = runOf(id)?.saved;
    const args = saved?.args as { target?: unknown; agents?: unknown } | undefined;
    const target = typeof args?.target === "string" ? args.target.split("/").findLast((part) => part !== "")?.slice(0, 60) : undefined;
    report({
      id,
      kind: "run",
      name: target === undefined ? info.meta.name : `${info.meta.name}: ${target}`,
      plugin: saved === undefined ? "workflow" : "autodev",
      step: stepsOf(info.meta.phases ?? []).join(","),
      ...(saved !== undefined && { session: saved.sessionId, size: typeof args?.agents === "number" ? args.agents : AGENTS }),
    });
    return id;
  };
  const itemKey = (run: string, slug: string): string => `${run}/${slug}`;
  const members = new Map<string, string>();
  events.on("workflow/start", (info) => void say(info));
  events.on("workflow/agent-start", (info, agent) => {
    const run = say(info);
    const id = String(agent.childId);
    members.set(`${run}/${agent.seq}`, id);
    const item = agent.item === undefined ? undefined : itemKey(run, agent.item);
    if (item !== undefined) began.add(item);
    report({
      id,
      kind: "agent",
      name: agent.label,
      run,
      parent: item ?? run,
      ...(item !== undefined && { item }),
      ...(agent.phase !== undefined && { step: agent.label.startsWith("repair-") ? "Implement" : stepOf(agent.phase) }),
    });
  });
  events.on("workflow/agent-end", (info, agent) => {
    const key = `${String(info.id)}/${agent.seq}`;
    const id = members.get(key);
    members.delete(key);
    if (id !== undefined) report({ id, kind: "agent", outcome: OUTCOME[agent.outcome] });
  });
  events.on("workflow/fact", (info, fact) => {
    const run = String(info.id);
    if (fact.fact !== "item" && fact.fact !== "next") return;
    const id = itemKey(run, fact.slug);
    const item = { id, kind: "item", name: fact.slug, run, parent: run } as const;
    if (fact.fact === "next") report({ ...item, step: stepOf(fact.phase) });
    else if (fact.state !== undefined) report({ ...item, ...standing(fact.state, began.has(id)) });
  });
  events.on("workflow/end", (info, result) => {
    const run = String(info.id);
    for (const key of began) if (key.startsWith(`${run}/`)) began.delete(key);
    report({ id: run, kind: "run", outcome: OUTCOME[result.stopReason] });
  });
}
