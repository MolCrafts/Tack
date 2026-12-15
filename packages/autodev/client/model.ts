import type { RunProgress, ItemProgress } from "../src/progress.ts";
import type { RunAgent } from "../src/runs.ts";

export const steps = ["Research", "Implement", "Port", "Verify", "Optimize", "Simplify"];
export function speeds(item: ItemProgress) {
  return item.speeds.map((speed) => {
    const target = speed.than === "oracle" ? item.needs[speed.backend] : undefined;
    return { ...speed, target, met: target === undefined ? undefined : speed.ratio >= target };
  });
}
export function board(progress: RunProgress, agents: RunAgent[]) {
  const bySeq = new Map(agents.map((a) => [a.seq, a]));
  const items = progress.items.map((item) => {
    const calls = progress.calls.filter((c) => c.item === item.slug && c.wave === item.wave);
    const result = item.final ?? (item.verdict === "green" ? "landed" : item.verdict);
    // The board marks a settled wave as through all phases, even if a gate stopped an item.
    const stopped = result === "blocked" ? steps.indexOf(calls.at(-1)?.phase ?? "") : -1;
    const trail = steps.map((title, index) => {
      const call = calls.findLast((c) => c.phase === title);
      const agent = call && bySeq.get(call.seq);
      let status = "pending";
      if (agent?.outcome === "running") status = "running";
      else if (index === stopped || agent?.outcome === "failed") status = "failed";
      else if ((stopped < 0 || index < stopped) && item.through.includes(title))
        status = result === "landed" && !agent && title === "Simplify" ? "skipped" : "done";
      return {
        title,
        status,
        elapsed: agent?.label ?? (item.continued && title === "Research" ? "Continued from previous wave" : ""),
      };
    });
    const status =
      result === "landed" || result === "blocked"
        ? result
        : trail.some((s) => s.status === "running")
          ? "running"
          : "pending";
    const best = Math.max(...item.speeds.map((s) => s.ratio));
    const label =
      status === "landed"
        ? "Landed" + (best > 0 ? " " + best.toFixed(2) + "×" : "")
        : status === "blocked"
          ? "Blocked"
          : (trail.find((s) => s.status === "running")?.title ?? result ?? "Pending");
    const attempts = item.attempt ?? 1;
    const meta = [
      item.continued ? "continued" : attempts + " attempt" + (attempts === 1 ? "" : "s"),
      calls.length + " call" + (calls.length === 1 ? "" : "s"),
    ].join(" · ");
    return { id: JSON.stringify([item.wave, item.slug]), name: item.slug, item, status, label, meta, trail, height: 52 };
  });
  const latest = new Map(items.toSorted((a, b) => a.item.wave - b.item.wave).map((i) => [i.name, i]));
  const tallies = ["landed", "running", "blocked"].map((status) => ({
    status,
    count: [...latest.values()].filter((i) => i.status === status).length,
  }));
  return { items, tallies };
}
