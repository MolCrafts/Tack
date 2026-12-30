import { spurState } from "../../../scripts/plugin-viewers/state.ts";
import { ITEM_STEPS, type RunProgress, type ItemProgress } from "../src/progress.ts";
import type { ItemFact, RulingFact, RunFacts } from "../src/facts.ts";
import type { Pace } from "../src/pace.ts";
import type { RunAgent } from "../src/runs.ts";

const steps = ITEM_STEPS;
/** What the panel calls the states of an item; one at work or waiting for its merge is shown by its steps. */
const NAMES = { merged: "merged", again: "continuing", parked: "continuing", handed_over: "blocked", blocked: "blocked", unfinished: "unfinished" };

export function speeds(item: Pick<ItemProgress, "speeds" | "needs">) {
  return item.speeds.map((speed) => {
    const target = speed.than === "oracle" ? item.needs[speed.backend] : undefined;
    return { ...speed, target, met: target === undefined ? undefined : speed.ratio >= target };
  });
}

/** What one looks for first is on top; a long run has hundreds of items, most of them merged. */
const GROUPS = [
  ["At work", ["running"]],
  ["Blocked", ["blocked"]],
  ["Waiting", ["pending", "continuing", "unfinished"]],
  ["Merged", ["merged"]],
] as const;

export const grouped = <T extends { status: string }>(items: readonly T[]) =>
  GROUPS.map(([label, of]) => ({ label, items: items.filter((item) => (of as readonly string[]).includes(item.status)) })).filter((group) => group.items.length > 0);

export interface BoardRow {
  id: string;
  name: string;
  item: ItemProgress;
  status: string;
  progress: ReturnType<typeof spurState>;
  meta: string;
  trail: { title: string; status: string; elapsed: string }[];
  height: number;
}

const HALTS: ReadonlySet<string> = new Set(["blocked", "handed_over", "parked", "again", "unfinished"]);

/** The step an item stopped at: a gate, a decision or the end of the run held it there. */
function haltedAt(state: string, calls: readonly RunAgent[]): string | undefined {
  if (!HALTS.has(state) || calls.some((call) => call.outcome === "running" && steps.includes(call.phase ?? ""))) return undefined;
  // Its last call may be the one that decides about it, which is no step.
  return calls.findLast(({ phase }) => phase !== undefined && steps.includes(phase))?.phase;
}

export function board(progress: RunProgress, agents: RunAgent[]) {
  const byItem = Map.groupBy(agents, (agent) => agent.item);
  const items: BoardRow[] = progress.items.map((item) => {
    const calls = byItem.get(item.slug) ?? [];
    const { state } = item;
    // Its progress counts an item that rests as through all steps; here it is through those before the one it stopped at.
    const stopped = steps.indexOf(haltedAt(state, calls) ?? "");
    const trail = steps.map((title, index) => {
      const agent = calls.findLast((c) => c.phase === title);
      let status = "pending";
      if (agent?.outcome === "running") status = "running";
      else if ((index === stopped && state === "blocked") || agent?.outcome === "failed") status = "failed";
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
      progress: spurState(status, trail, best),
      meta,
      trail,
      height: 52,
    };
  });
  const tallies = [
    ["merged", "done"],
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

export type SwarmTone = "working" | "waiting" | "deciding" | "blocked" | "merged";

/** What the panel calls the state a mark shows. */
export const TONE_NAMES: Record<SwarmTone, string> = { working: "Working", waiting: "Waiting", deciding: "Deciding", blocked: "Blocked", merged: "Merged" };

export const FLOW_STAGES = [
  "Queue",
  "Research",
  "Implement",
  "Port",
  "Review",
  "Simplify",
  "Optimize",
  "Verify",
  "To merge",
  "Merged",
] as const;

export type FlowStage = (typeof FLOW_STAGES)[number];

export interface SwarmItem {
  slug: string;
  /** Set when the run divides its work into areas: its name, and its id. */
  area?: string;
  areaId?: string;
  /** What its lead ruled on it, the newest last. */
  rulings: RulingFact[];
  stage: FlowStage;
  tone: SwarmTone;
  /** Why it is where it is, in a few words. */
  hint: string;
  note?: string;
  /** What it waits for, and since when. */
  wait?: { why: string; since: string; for?: string };
  /** What was decided about it last, and is no longer open. */
  decision?: string;
  since: string;
  /** When it came to its stage: what moved last is drawn last. */
  movedAt: string;
  /** The items it comes after. */
  after: string[];
  gates: ReturnType<typeof speeds>;
  attempt: number;
  trail: BoardRow["trail"];
  /** The step before the one it is at. */
  from?: string;
}

/** An area with its lead: what is open there, what was merged, and what the lead ruled. */
export interface AreaView {
  id: string;
  name: string;
  items: SwarmItem[];
  merged: number;
  rulings: RulingFact[];
}

/** What a ruling is called: the matter, and what became of it. */
const MATTERS: Record<RulingFact["kind"], string> = { order: "Order", plan: "Plan", question: "Question", report: "Findings", merge: "Merge" };
const RULED: Record<RulingFact["kind"], Record<string, string>> = {
  order: { go_on: "given out", give_up: "given up" },
  plan: { go_on: "approved", redo: "sent back", give_up: "given up" },
  question: { go_on: "answered", give_up: "given up" },
  report: { go_on: "read", give_up: "given up" },
  merge: { accept: "approved", go_on: "sent back", give_up: "refused" },
};
export const rulingName = ({ kind, decision }: Pick<RulingFact, "kind" | "decision">): string => `${MATTERS[kind]} ${RULED[kind][decision] ?? decision.replaceAll("_", " ")}`;

/** The areas of a run; one that has none is one area, once its lead has ruled. */
function areasOf(facts: RunFacts | undefined, items: SwarmItem[]): AreaView[] {
  const rulings = facts?.rulings ?? [];
  const areas = facts?.areas ?? [];
  const view = (id: string, name: string, its: SwarmItem[], said: RulingFact[]) => ({ id, name, items: its, merged: its.filter(({ tone }) => tone === "merged").length, rulings: said });
  if (areas.length === 0) return rulings.length === 0 ? [] : [view(rulings[0]!.area, "All items", items, rulings)];
  // An item without an area is one of the first, as the loop has it.
  const known = new Set(areas.map(({ id }) => id));
  const idOf = ({ areaId }: SwarmItem) => (areaId !== undefined && known.has(areaId) ? areaId : areas[0]!.id);
  return areas.map(({ id, name }) => view(id, name, items.filter((item) => idOf(item) === id), rulings.filter(({ area }) => area === id)));
}

export interface StageCluster {
  name: FlowStage;
  items: SwarmItem[];
}

/** `state`: what the loop said last. The progress of a run that ended calls every open item unfinished. */
function stageOfItem(item: ItemProgress | ItemFact, state: string, calls: readonly RunAgent[], row?: BoardRow): FlowStage {
  if (state === "merged") return "Merged";
  if (state === "green") return "To merge";
  if (state === "queued" || state === "later") return "Queue";
  const halted = haltedAt(item.state, calls);
  if (halted) return halted as FlowStage;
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
  if (item.state === "merged") return "merged";
  if (item.state === "blocked" || item.state === "handed_over") return "blocked";
  if (live && item.asks) return "deciding";
  if (live && row?.trail.some((s) => s.status === "running")) return "working";
  if (waitReason || item.state === "queued" || item.state === "green" || item.state === "parked" || item.state === "again" || item.state === "later")
    return "waiting";
  return live && item.state === "writing" ? "working" : "waiting";
}

/** A few words beside the name of an item. */
function hintOf(item: ItemProgress | ItemFact, { tone, wait, open }: { tone: SwarmTone; wait?: SwarmItem["wait"]; open: string[] }): string {
  if (tone === "merged") return item.speeds.length > 0 ? `${Math.max(...item.speeds.map((speed) => speed.ratio)).toFixed(2)}×` : "";
  if (wait?.for) return `${wait.for} is being changed`;
  if (open.length > 0) return `after ${open.join(", ")}`;
  return item.note ?? wait?.why ?? "";
}

function saidOf({ stage, tone, from }: SwarmItem): string {
  if (tone === "deciding") return "an agent decides how it goes on";
  if (tone === "blocked") return `blocked at ${stage}`;
  if (stage === "Queue") return "→ Queue";
  const before = stage === "Merged" ? "To merge" : stage === "To merge" ? "Verify" : (from ?? "Queue");
  return `${before} → ${stage}`;
}

/** What happened last, for the line at the bottom. */
function latestOf(items: readonly SwarmItem[]) {
  const item = items.toSorted((a, b) => a.movedAt.localeCompare(b.movedAt)).at(-1);
  return item && { slug: item.slug, tone: item.tone, at: item.movedAt, said: saidOf(item), value: item.tone === "merged" ? item.hint : "" };
}

/** The state of the run in the toolbar: what somebody has to know first. */
export function badgeOf({ status, interrupted, paused, stopPolicy }: { status: string; interrupted?: boolean; paused?: boolean; stopPolicy?: string }, { trunk }: Pick<SpurModel, "trunk">, ending: boolean): { tone: "accent" | "neutral" | "success" | "warning" | "danger"; text: string } {
  if (status === "cancelled") return { tone: "neutral", text: "Canceled" };
  if (status === "completed") return { tone: "success", text: "Completed" };
  if (status !== "running") return { tone: "danger", text: interrupted ? "Interrupted" : "Failed" };
  if (paused) return { tone: "warning", text: "Paused" };
  if (ending || stopPolicy) return { tone: "neutral", text: stopPolicy === "after_items" ? "Stopping Items" : stopPolicy === "after_queue" ? "Draining Queue" : "Ending" };
  if (trunk.suite?.ok === false) return { tone: "danger", text: "Trunk Red" };
  return { tone: "accent", text: "Running" };
}

export function buildSpurModel(
  run: {
    status: string;
    agents: RunAgent[];
    progress: RunProgress;
    facts?: RunFacts;
    pace?: Pace;
    saved?: { args?: { target_branch?: string; [name: string]: unknown } };
  },
  rows: BoardRow[],
) {
  const live = run.status === "running";
  const rowBySlug = new Map(rows.map((r) => [r.item.slug, r]));
  const areaNames = new Map((run.facts?.areas ?? []).map((a) => [a.id, a.name]));
  const rulings = run.facts?.rulings ?? [];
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

  const merged = new Set([...mergedMap.values()].flatMap((item) => (item.state === "merged" ? [item.slug] : [])));
  const items = [...mergedMap.values()]
    .map((raw): SwarmItem => {
      const row = rowBySlug.get(raw.slug);
      const calls = byItemCalls.get(raw.slug) ?? [];
      const stage = stageOfItem(raw, run.facts?.items[raw.slug]?.state ?? raw.state, calls, row);
      const after = raw.after ?? [];
      const open = after.filter((slug) => !merged.has(slug));
      const waiting = waitBySlug.get(raw.slug);
      const wait = waiting && waiting.for === undefined && raw.state === "queued" && open.length > 0 ? { ...waiting, why: open.join(", ") } : waiting;
      const tone = toneOfItem(raw, row, wait?.why, live);
      const last = calls.at(-1);
      return {
        slug: raw.slug,
        area: raw.area && (areaNames.get(raw.area) ?? raw.area),
        areaId: raw.area,
        rulings: rulings.filter(({ slug }) => slug === raw.slug),
        stage,
        tone,
        hint: hintOf(raw, { tone, wait, open }),
        note: raw.note,
        wait,
        decision: raw.asks ? undefined : raw.decision,
        since: raw.since,
        movedAt: last !== undefined && last.startedAt > raw.since ? last.startedAt : raw.since,
        after,
        gates: speeds(raw),
        attempt: raw.attempt,
        trail: row?.trail ?? [],
        from: calls.findLast((call) => call.phase !== last?.phase)?.phase,
      };
    })
    .toSorted((a, b) => a.slug.localeCompare(b.slug));

  const gates = items.flatMap((item) => item.gates).filter((gate) => gate.met !== undefined);
  const suite = run.facts?.suite;
  return {
    items,
    /** How many items are in each state. */
    counts: Object.fromEntries((Object.keys(TONE_NAMES) as SwarmTone[]).map((tone) => [tone, items.filter((item) => item.tone === tone).length])) as Record<SwarmTone, number>,
    stages: FLOW_STAGES.map((name): StageCluster => ({ name, items: items.filter((item) => item.stage === name) })),
    areas: areasOf(run.facts, items),
    /** What the chief of staff reported, the newest first. */
    reports: (run.facts?.reports ?? []).toReversed(),
    /** Speed gates met, of those measured. */
    gates: { met: gates.filter((gate) => gate.met).length, measured: gates.length },
    sentBack: items.filter((item) => item.attempt > 1 && item.tone !== "merged").length,
    trunk: { name: run.saved?.args?.target_branch || "trunk", suite },
    latest: latestOf(items),
  };
}

export type SpurModel = ReturnType<typeof buildSpurModel>;
