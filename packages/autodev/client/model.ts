import { autodevState } from "../../../scripts/plugin-viewers/state.ts";
import { ITEM_STEPS, type RunProgress, type ItemProgress } from "../src/progress.ts";
import type { ItemFact, RunFacts } from "../src/facts.ts";
import type { Pace } from "../src/pace.ts";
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

export interface BoardRow {
  id: string;
  name: string;
  item: ItemProgress;
  status: string;
  progress: ReturnType<typeof autodevState>;
  meta: string;
  trail: { title: string; status: string; elapsed: string }[];
  height: number;
}

export function board(progress: RunProgress, agents: RunAgent[]) {
  const byItem = Map.groupBy(agents, (agent) => agent.item);
  const items: BoardRow[] = progress.items.map((item) => {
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

/* --------------------------------------------------------------------------
 * High-Density Multi-Scale View Models (100 – 1,000+ Concurrent Agents)
 * -------------------------------------------------------------------------- */

export type SwarmTone = "working" | "waiting" | "needs-user" | "blocked" | "landed";

export const FLOW_STAGES = [
  "Queue",
  "Research",
  "Implement",
  "Port",
  "Review",
  "Simplify",
  "Optimize",
  "Verify",
  "Merge",
  "Landed",
] as const;

export type FlowStage = (typeof FLOW_STAGES)[number];

/** Core anchor stages always shown in Flow even when empty so pipeline flow reads left-to-right. */
const ANCHOR_STAGES = new Set<FlowStage>(["Queue", "Research", "Implement", "Optimize", "Merge", "Landed"]);

export interface SwarmItem {
  slug: string;
  id: string;
  areaId: string;
  areaName: string;
  stage: FlowStage;
  tone: SwarmTone;
  statusLabel: string;
  waitReason?: string;
  waitPath?: string;
  waitSince?: string;
  asks: boolean;
  note?: string;
  attempt: number;
  calls: number;
  bestSpeed?: number;
  mergedAt?: string;
  row?: BoardRow;
}

export interface Valve {
  id: string;
  title: string;
  subtitle: string;
  value: string;
  tone: "warning" | "danger" | "neutral" | "accent";
  slugs: Set<string>;
}

export interface StageCluster {
  name: FlowStage;
  items: SwarmItem[];
  working: number;
  waiting: number;
  needsUser: number;
  blocked: number;
  landed: number;
  warn: boolean;
  subtitle: string;
}

function stageOfItem(item: ItemProgress | ItemFact, row?: BoardRow): FlowStage {
  const { state } = item;
  if (state === "merged") return "Landed";
  if (state === "green") return "Merge";
  if (state === "queued" || state === "later") return "Queue";
  const running = row?.trail.find((s) => s.status === "running")?.title;
  if (running && (FLOW_STAGES as readonly string[]).includes(running)) return running as FlowStage;
  const failed = row?.trail.findLast((s) => s.status === "failed")?.title;
  if (failed && (FLOW_STAGES as readonly string[]).includes(failed)) return failed as FlowStage;
  const done = row?.trail.findLast((s) => s.status === "done")?.title;
  if (done) {
    const idx = ITEM_STEPS.indexOf(done);
    const next = ITEM_STEPS[Math.min(ITEM_STEPS.length - 1, idx + 1)];
    if (next && (FLOW_STAGES as readonly string[]).includes(next)) return next as FlowStage;
  }
  return state === "writing" ? "Implement" : "Queue";
}

function toneOfItem(item: ItemProgress | ItemFact, row: BoardRow | undefined, waitReason: string | undefined, live: boolean): SwarmTone {
  if (item.state === "merged") return "landed";
  if (item.asks || item.state === "handed_over") return "needs-user";
  if (item.state === "blocked") return "blocked";
  if (live && row?.trail.some((s) => s.status === "running")) return "working";
  if (waitReason || item.state === "queued" || item.state === "green" || item.state === "parked" || item.state === "again" || item.state === "later")
    return "waiting";
  return live && item.state === "writing" ? "working" : "waiting";
}

export function buildAutodevModel(
  run: {
    status: string;
    agents: RunAgent[];
    progress: RunProgress;
    facts?: RunFacts;
    pace?: Pace;
    saved?: { args?: { agents?: number } };
  },
  rows: BoardRow[],
) {
  const live = run.status === "running";
  const rowBySlug = new Map(rows.map((r) => [r.item.slug, r]));
  const areaNames = new Map((run.facts?.areas ?? []).map((a) => [a.id, a.name]));
  const waitBySlug = new Map<string, { why: string; since: string; for?: string }>();
  for (const group of run.pace?.waiting ?? []) {
    for (const w of group.items) waitBySlug.set(w.slug, { why: group.why, since: w.since, for: w.for });
  }
  const byItemCalls = Map.groupBy(run.agents, (a) => a.item);

  // Merge progress.items with facts.items so queued/waiting items are always represented in the swarm.
  const mergedMap = new Map<string, ItemProgress | ItemFact>();
  for (const item of run.progress.items) mergedMap.set(item.slug, item);
  for (const fact of Object.values(run.facts?.items ?? {})) {
    if (!mergedMap.has(fact.slug)) mergedMap.set(fact.slug, fact);
  }

  const items: SwarmItem[] = [...mergedMap.values()].map((raw) => {
    const row = rowBySlug.get(raw.slug);
    const wait = waitBySlug.get(raw.slug);
    const calls = byItemCalls.get(raw.slug)?.length ?? 0;
    const areaId = raw.area || "General";
    const areaName = areaNames.get(areaId) ?? (raw.area ? raw.area : "General");
    const stage = stageOfItem(raw, row);
    const tone = toneOfItem(raw, row, wait?.why, live);
    const bestSpeed = raw.speeds.length > 0 ? Math.max(...raw.speeds.map((s) => s.ratio)) : undefined;
    const statusLabel =
      tone === "landed"
        ? bestSpeed !== undefined
          ? `landed ${bestSpeed.toFixed(2)}×`
          : "landed"
        : tone === "needs-user"
          ? raw.asks
            ? "Needs answer"
            : "Handed over"
          : tone === "blocked"
            ? `blocked at ${stage}`
            : wait
              ? wait.why
              : row?.progress.label || stage;

    return {
      slug: raw.slug,
      id: row?.id ?? JSON.stringify([raw.round, raw.slug]),
      areaId,
      areaName,
      stage,
      tone,
      statusLabel,
      waitReason: wait?.why,
      waitPath: wait?.for,
      waitSince: wait?.since ?? raw.since,
      asks: Boolean(raw.asks),
      note: raw.note,
      attempt: raw.attempt,
      calls,
      bestSpeed,
      mergedAt: raw.mergedAt,
      row,
    };
  });

  // Sort items deterministically so dot positions stay rock-solid across 3s polling updates.
  items.sort((a, b) => a.slug.localeCompare(b.slug));

  const counts = {
    all: items.length,
    working: items.filter((i) => i.tone === "working").length,
    waiting: items.filter((i) => i.tone === "waiting").length,
    needsUser: items.filter((i) => i.tone === "needs-user").length,
    blocked: items.filter((i) => i.tone === "blocked").length,
    landed: items.filter((i) => i.tone === "landed").length,
  };

  // Active stages: always keep anchor stages + any intermediate stage that currently has items.
  const stageMap = new Map<FlowStage, SwarmItem[]>(FLOW_STAGES.map((s) => [s, []]));
  for (const item of items) stageMap.get(item.stage)!.push(item);

  const stages: StageCluster[] = FLOW_STAGES.filter((name) => ANCHOR_STAGES.has(name) || stageMap.get(name)!.length > 0).map((name) => {
    const own = stageMap.get(name)!;
    const working = own.filter((i) => i.tone === "working").length;
    const waiting = own.filter((i) => i.tone === "waiting").length;
    const needsUser = own.filter((i) => i.tone === "needs-user").length;
    const blocked = own.filter((i) => i.tone === "blocked").length;
    const landed = own.filter((i) => i.tone === "landed").length;
    const warn = (waiting + needsUser > working && waiting + needsUser > 0) || blocked > 0;
    const subtitle =
      name === "Landed"
        ? `${landed} merged`
        : name === "Queue" || name === "Merge"
          ? `${own.length} waiting`
          : working > 0
            ? `${working} working${blocked ? ` · ${blocked} blk` : ""}`
            : own.length > 0
              ? `${own.length} ${blocked ? "blocked" : "waiting"}`
              : "idle";
    return { name, items: own, working, waiting, needsUser, blocked, landed, warn, subtitle };
  });

  // Repair / retry back-edges (items with attempt > 1 or failed calls)
  const retryCount = items.filter((i) => i.attempt > 1 || i.tone === "blocked").length;

  // Domain areas for Matrix & Area filter dropdown
  const areaBuckets = new Map<string, { id: string; name: string; items: SwarmItem[] }>();
  for (const item of items) {
    let bucket = areaBuckets.get(item.areaId);
    if (!bucket) {
      bucket = { id: item.areaId, name: item.areaName, items: [] };
      areaBuckets.set(item.areaId, bucket);
    }
    bucket.items.push(item);
  }
  const areas = [...areaBuckets.values()].sort((a, b) => b.items.length - a.items.length);

  // Needs-you items (asks or handed_over)
  const needsYou = items.filter((i) => i.tone === "needs-user");

  // Bottleneck Valves (clickable cross-filters for Flow, Matrix & Stream)
  const valves: Valve[] = [];
  const fileWaits = items.filter((i) => i.waitReason === "A file another item is changing");
  const mergeWaits = items.filter((i) => i.waitReason === "The merge" || i.stage === "Merge");
  const freeWaits = items.filter((i) => i.waitReason === "A free agent");
  const otherWaits = items.filter(
    (i) => i.tone === "waiting" && !fileWaits.includes(i) && !mergeWaits.includes(i) && !freeWaits.includes(i),
  );
  const blockedOrLoop = items.filter((i) => i.tone === "blocked" || i.attempt > 1);

  if (mergeWaits.length > 0) {
    valves.push({
      id: "valve:merge",
      title: "Merge Queue",
      subtitle: run.facts?.suite?.ok === false ? "Target suite red" : "Waiting for autodev/green",
      value: String(mergeWaits.length),
      tone: "warning",
      slugs: new Set(mergeWaits.map((i) => i.slug)),
    });
  }
  if (fileWaits.length > 0) {
    const byPath = new Map<string, number>();
    for (const i of fileWaits) {
      const p = i.waitPath ?? "shared file";
      byPath.set(p, (byPath.get(p) ?? 0) + 1);
    }
    const sortedPaths = [...byPath.entries()].sort((a, b) => b[1] - a[1]);
    const top = sortedPaths[0];
    valves.push({
      id: "valve:file",
      title: "File Lock",
      subtitle: top ? `${top[0]}${sortedPaths.length > 1 ? ` + ${sortedPaths.length - 1} more` : ""}` : "Waiting on edited file",
      value: String(fileWaits.length),
      tone: "warning",
      slugs: new Set(fileWaits.map((i) => i.slug)),
    });
  }
  if (freeWaits.length > 0) {
    valves.push({
      id: "valve:agent",
      title: "Agent Capacity",
      subtitle: `Waiting for free slot (${run.pace?.agents.now ?? counts.working}/${run.pace?.agents.places ?? "?"})`,
      value: String(freeWaits.length),
      tone: "neutral",
      slugs: new Set(freeWaits.map((i) => i.slug)),
    });
  }
  if (blockedOrLoop.length > 0) {
    valves.push({
      id: "valve:blocked",
      title: "Blocked & Retries",
      subtitle: `${counts.blocked} blocked · ${items.filter((i) => i.attempt > 1).length} multi-attempt`,
      value: String(blockedOrLoop.length),
      tone: counts.blocked > 0 ? "danger" : "warning",
      slugs: new Set(blockedOrLoop.map((i) => i.slug)),
    });
  }
  if (otherWaits.length > 0) {
    valves.push({
      id: "valve:other",
      title: "Other Waits",
      subtitle: [...new Set(otherWaits.map((i) => i.waitReason).filter(Boolean))].slice(0, 2).join(" · ") || "Queued",
      value: String(otherWaits.length),
      tone: "neutral",
      slugs: new Set(otherWaits.map((i) => i.slug)),
    });
  }

  // Recently landed items (newest first)
  const recentlyLanded = items
    .filter((i) => i.tone === "landed")
    .sort((a, b) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""))
    .slice(0, 5);

  // Backend gate parity summary (for Matrix footer)
  const backendMap = new Map<string, { name: string; where: string; met: number; total: number }>();
  for (const b of run.progress.backends ?? []) backendMap.set(b.name, { name: b.name, where: b.where, met: 0, total: 0 });
  for (const row of rows) {
    for (const sp of speeds(row.item)) {
      if (sp.than !== "oracle") continue;
      let entry = backendMap.get(sp.backend);
      if (!entry) {
        entry = { name: sp.backend, where: "measured", met: 0, total: 0 };
        backendMap.set(sp.backend, entry);
      }
      entry.total += 1;
      if (sp.met !== false) entry.met += 1;
    }
  }
  const backends = [...backendMap.values()];

  // Diagnostic headline (answers "what is happening right now" in one glance)
  const activeCount = run.pace?.agents.now ?? counts.working;
  const places = run.pace?.agents.places ?? run.saved?.args?.agents;
  const headline =
    needsYou.length > 0
      ? `${needsYou.length} item${needsYou.length === 1 ? "" : "s"} waiting for your answer · ${activeCount} active`
      : mergeWaits.length > 0
        ? `Merge queue holds ${mergeWaits.length} branch${mergeWaits.length === 1 ? "" : "es"} · ${activeCount} active`
        : fileWaits.length > 0
          ? `${fileWaits.length} item${fileWaits.length === 1 ? "" : "s"} waiting on file locks · ${activeCount} active`
          : live
            ? `${activeCount}${places ? ` of ${places}` : ""} agents active · ${counts.landed} landed`
            : `${counts.landed} of ${counts.all} items landed`;

  return {
    items,
    counts,
    stages,
    areas,
    valves,
    needsYou,
    recentlyLanded,
    backends,
    retryCount,
    headline,
  };
}
