/**
 * Tells @tack/footage how a run stands: the run, its agents with their step
 * and item, and every item's state. The engine's own events carry no item and
 * see each agent of the loop as a run of its own, so the loop's do it.
 */
import { basename } from "node:path";
import { report, type Activity } from "@tack/devkit";
import type { ItemState } from "./facts.js";
import { AGENTS } from "./loop/settings.js";
import type { RunView, WorkflowEvents } from "./runs.js";

/** The steps as a reader follows an item through them; a phase that is none of them is its own step. */
const STEP: Record<string, string> = { Deliver: "Merge", Finish: "Wrap up" };
export const stepOf = (phase: string): string => STEP[phase] ?? phase;

/** Where an item in this state goes next, and whether it ended; all others go to Implement. */
const STANDING: Partial<Record<ItemState, Pick<Activity, "step" | "outcome">>> = {
  green: { step: "Merge" },
  merged: { step: "Merge", outcome: "ok" },
  handed_over: { step: "Handed over", outcome: "ok" },
  blocked: { outcome: "failed" },
};

const OUTCOME = { completed: "ok", failed: "failed", cancelled: "cancelled", error: "failed" } as const;

export function reportRuns(events: WorkflowEvents, runOf: (id: string) => RunView | undefined): void {
  /** A run is known to belong to a session only after its start was announced: said again with its first agent. */
  const say = (info: { id: unknown; meta: { name: string; phases?: { title: string }[] } }): string => {
    const id = String(info.id);
    const saved = runOf(id)?.saved;
    const { target, agents = AGENTS } = (saved?.args ?? {}) as { target?: string; agents?: number };
    const name = target === undefined ? info.meta.name : `${info.meta.name}: ${basename(target).slice(0, 60)}`;
    const step = [...new Set(info.meta.phases?.map(({ title }) => stepOf(title)))].join(",");
    report({ id, kind: "run", name, step, ...(saved === undefined ? { plugin: "workflow" } : { plugin: "spur", session: saved.sessionId, size: agents }) });
    return id;
  };
  const members = new Map<string, string>();
  events.on("workflow/start", (info) => void say(info));
  events.on("workflow/agent-start", (info, { seq, childId, label, phase, item: slug }) => {
    const run = say(info);
    const id = String(childId);
    members.set(`${run}/${seq}`, id);
    const item = slug && `${run}/${slug}`;
    report({ id, kind: "agent", name: label, run, parent: item ?? run, item, step: label.startsWith("repair-") ? "Implement" : phase && stepOf(phase) });
  });
  events.on("workflow/agent-end", (info, { seq, outcome }) => {
    const key = `${String(info.id)}/${seq}`;
    report({ id: members.get(key)!, kind: "agent", outcome: OUTCOME[outcome] });
    members.delete(key);
  });
  events.on("workflow/fact", (info, fact) => {
    if (fact.fact !== "item" && fact.fact !== "next") return;
    const run = String(info.id);
    const item = { id: `${run}/${fact.slug}`, kind: "item", name: fact.slug, run, parent: run } as const;
    if (fact.fact === "next") report({ ...item, step: stepOf(fact.phase) });
    else if (fact.state !== undefined) report({ ...item, ...(STANDING[fact.state] ?? { step: "Implement" }) });
  });
  events.on("workflow/end", (info, result) => report({ id: String(info.id), kind: "run", outcome: OUTCOME[result.stopReason] }));
}
