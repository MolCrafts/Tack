import { autodevState } from "../../../scripts/plugin-viewers/state.ts";
import { ITEM_STEPS, type RunProgress, type ItemProgress } from "../src/progress.ts";
import type { RunAgent } from "../src/runs.ts";

const steps = ITEM_STEPS;
/** What the panel calls the states of an item; one at work or waiting for its merge is shown by its steps. */
const NAMES = { merged: "landed", again: "continuing", parked: "continuing", handed_over: "needs-user", blocked: "blocked", unfinished: "unfinished" };
export function speeds(item: ItemProgress) {
  return item.speeds.map((speed) => {
    const target = speed.than === "oracle" ? item.needs[speed.backend] : undefined;
    return { ...speed, target, met: target === undefined ? undefined : speed.ratio >= target };
  });
}
/** What one looks for first is on top; a long run has hundreds of items, most of them landed. */
const GROUPS = [
  ["At work", ["running"]],
  ["Needs a person", ["needs-user"]],
  ["Blocked", ["blocked"]],
  ["Waiting", ["pending", "continuing", "unfinished"]],
  ["Landed", ["landed"]],
] as const;
export const grouped = <T extends { status: string }>(items: readonly T[]) =>
  GROUPS.map(([label, of]) => ({ label, items: items.filter((item) => (of as readonly string[]).includes(item.status)) })).filter((group) => group.items.length > 0);
export function board(progress: RunProgress, agents: RunAgent[]) {
  const byItem = Map.groupBy(agents, (agent) => agent.item);
  const items = progress.items.map((item) => {
    const calls = byItem.get(item.slug) ?? [];
    const { state } = item;
    // An item that rests is through all steps on the board, even if a gate stopped it.
    const stopped = state === "blocked" ? steps.indexOf(calls.at(-1)?.phase ?? "") : -1;
    const trail = steps.map((title, index) => {
      const agent = calls.findLast((c) => c.phase === title);
      let status = "pending";
      if (agent?.outcome === "running") status = "running";
      else if (index === stopped || agent?.outcome === "failed") status = "failed";
      else if ((stopped < 0 || index < stopped) && item.through.includes(title)) status = "done";
      // Not every item is reviewed: tooling is not, nor any item of a run with review off.
      if (title === "Review" && !agent && (state === "merged" || state === "green" || calls.some((c) => steps.indexOf(c.phase ?? "") > index))) status = "skipped";
      return {
        title,
        status,
        elapsed: agent?.label ?? (item.continued && title === "Research" ? "Continued from an earlier run" : ""),
      };
    });
    const status = NAMES[state as keyof typeof NAMES] ?? (state === "green" || trail.some((s) => s.status === "running") ? "running" : "pending");
    const best = Math.max(...item.speeds.map((s) => s.ratio));
    const meta = [
      item.round > 0 && "census " + item.round,
      item.continued ? "continued" : item.attempt + " attempt" + (item.attempt === 1 ? "" : "s"),
      // None: an earlier part of the run did the work.
      calls.length > 0 && calls.length + " call" + (calls.length === 1 ? "" : "s"),
    ].filter(Boolean).join(" · ");
    return {
      id: JSON.stringify([item.round, item.slug]),
      name: item.slug,
      item,
      status,
      progress: autodevState(status, trail, best),
      meta,
      trail,
      height: 52,
    };
  });
  const tallies = [
    ["landed", "done"],
    ["running", "partial"],
    ["blocked", "failed"],
  ].map(([label, status]) => ({
    label,
    status,
    count: items.filter((i) => i.progress.tone === status).length,
  }));
  return { items, tallies };
}
