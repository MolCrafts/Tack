import { spurState } from "../../../scripts/plugin-viewers/state.ts";
import { ITEM_STEPS, type RunProgress, type ItemProgress } from "../src/progress.ts";
import type { ItemFact, RunFacts } from "../src/facts.ts";
import type { Pace } from "../src/pace.ts";
import type { RunAgent } from "../src/runs.ts";

const steps = ITEM_STEPS;
/** What the panel calls the states of an item; one at work or waiting for its merge is shown by its steps. */
const NAMES = { merged: "merged", again: "continuing", parked: "continuing", handed_over: "needs-user", blocked: "blocked", unfinished: "unfinished" };

export function speeds(item: Pick<ItemProgress, "speeds" | "needs">) {
  return item.speeds.map((speed) => {
    const target = speed.than === "oracle" ? item.needs[speed.backend] : undefined;
    return { ...speed, target, met: target === undefined ? undefined : speed.ratio >= target };
  });
}

/** What one looks for first is on top; a long run has hundreds of items, most of them merged. */
const GROUPS = [
  ["At work", ["running"]],
  ["Needs a person", ["needs-user"]],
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

/** The step an item stopped at: a gate, a question or the end of the run held it there. */
function haltedAt(state: string, calls: readonly RunAgent[]): string | undefined {
  if (!HALTS.has(state) || calls.some((call) => call.outcome === "running")) return undefined;
  const last = calls.at(-1)?.phase;
  return steps.find((step) => step === last);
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

export type SwarmTone = "working" | "waiting" | "needs-user" | "blocked" | "merged";

/** What the panel calls the state a mark shows. */
export const TONE_NAMES: Record<SwarmTone, string> = { working: "Working", waiting: "Waiting", "needs-user": "Needs You", blocked: "Blocked", merged: "Merged" };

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
  /** Set when the run divides its work into areas. */
  area?: string;
  stage: FlowStage;
  tone: SwarmTone;
  /** Why it is where it is, in a few words. */
  hint: string;
  note?: string;
  /** What it waits for, and since when. */
  wait?: { why: string; since: string; for?: string };
  asks: boolean;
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
  if (item.asks || item.state === "handed_over") return "needs-user";
  if (item.state === "blocked") return "blocked";
  if (live && row?.trail.some((s) => s.status === "running")) return "working";
  if (waitReason || item.state === "queued" || item.state === "green" || item.state === "parked" || item.state === "again" || item.state === "later")
    return "waiting";
  return live && item.state === "writing" ? "working" : "waiting";
}

/** A few words beside the name of an item. */
function hintOf(item: ItemProgress | ItemFact, { tone, wait, open }: { tone: SwarmTone; wait?: SwarmItem["wait"]; open: string[] }): string {
  if (tone === "merged") return item.speeds.length > 0 ? `${Math.max(...item.speeds.map((speed) => speed.ratio)).toFixed(2)}×` : "";
  if (item.state === "handed_over") return item.note ?? "handed over to you";
  if (wait?.for) return `${wait.for} is being changed`;
  if (open.length > 0) return `after ${open.join(", ")}`;
  return item.note ?? wait?.why ?? "";
}

function saidOf({ stage, tone, asks, from }: SwarmItem): string {
  if (asks) return "waits for your answer";
  if (tone === "needs-user") return "handed over to you";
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
export function badgeOf({ status, interrupted }: { status: string; interrupted?: boolean }, { questions, trunk }: Pick<SpurModel, "questions" | "trunk">, ending: boolean): { tone: "accent" | "neutral" | "success" | "warning" | "danger"; text: string } {
  if (status === "cancelled") return { tone: "neutral", text: "Canceled" };
  if (status === "completed") return { tone: "success", text: "Completed" };
  if (status !== "running") return { tone: "danger", text: interrupted ? "Interrupted" : "Failed" };
  if (ending) return { tone: "neutral", text: "Ending" };
  if (trunk.suite?.ok === false) return { tone: "danger", text: "Trunk Red" };
  return questions.length > 0 ? { tone: "warning", text: "Needs You" } : { tone: "accent", text: "Running" };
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
        stage,
        tone,
        hint: hintOf(raw, { tone, wait, open }),
        note: raw.note,
        wait,
        asks: Boolean(raw.asks),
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
    /** A question holds its item until it is answered, the oldest first; what was handed over has left the run and takes no answer. */
    questions: items.filter((item) => item.asks && item.tone === "needs-user").toSorted((a, b) => a.since.localeCompare(b.since)),
    /** Speed gates met, of those measured. */
    gates: { met: gates.filter((gate) => gate.met).length, measured: gates.length },
    sentBack: items.filter((item) => item.attempt > 1 && item.tone !== "merged").length,
    trunk: { name: run.saved?.args?.target_branch || "trunk", suite },
    latest: latestOf(items),
  };
}

export type SpurModel = ReturnType<typeof buildSpurModel>;
