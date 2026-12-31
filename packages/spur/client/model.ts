// What the panel shows of a run, from its facts and agent calls: every item at a stage, in a state, with its reasons.
import { type ItemFact, noFacts, type RulingFact, type RunFacts } from "../src/facts.ts";
import type { Pace } from "../src/pace.ts";
import { ITEM_STEPS, type ItemProgress, runProgress } from "../src/progress.ts";
import type { RunAgent, RunView } from "../src/runs.ts";

export type SwarmTone = "working" | "waiting" | "deciding" | "blocked" | "merged";

/** What the panel calls the state a mark shows. */
export const TONE_NAMES: Record<SwarmTone, string> = { working: "Working", waiting: "Waiting", deciding: "Deciding", blocked: "Blocked", merged: "Merged" };

const FLOW_STAGES = ["Queue", "Implement", "Review", "To merge", "Merging", "Merged"] as const;
type FlowStage = (typeof FLOW_STAGES)[number];

type Trail = { title: string; status: "pending" | "running" | "failed" | "done" | "skipped" }[];
/** What an item waits for, and since when. */
type Wait = { why: string; since: string; for?: string };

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
  wait?: Wait;
  /** What was decided about it last, and is no longer open. */
  decision?: string;
  /** When it came to its stage: what moved last is drawn last. */
  movedAt: string;
  /** The items it comes after. */
  after: string[];
  gates: ReturnType<typeof speeds>;
  attempt: number;
  trail: Trail;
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

const speeds = (item: ItemProgress) =>
  item.speeds.map((speed) => {
    const target = speed.than === "oracle" ? item.needs[speed.backend] : undefined;
    return { ...speed, target, met: target === undefined ? undefined : speed.ratio >= target };
  });

const HALTS: ReadonlySet<string> = new Set(["blocked", "handed_over", "parked", "again", "unfinished"]);
const isStep = ({ phase }: RunAgent) => ITEM_STEPS.includes(phase!);

/** The step an item stopped at: a gate, a decision or the end of the run held it there. */
function haltedAt(state: string, calls: readonly RunAgent[]): string | undefined {
  if (!HALTS.has(state) || calls.some((call) => call.outcome === "running" && isStep(call))) return undefined;
  // Its last call may be the one that decides about it, which is no step.
  return calls.findLast(isStep)?.phase;
}

function trailOf({ state, through }: ItemProgress, calls: readonly RunAgent[], halted: string | undefined): Trail {
  // Its progress counts an item that rests as through all steps; here it is through those before the one it stopped at, and through none before its first.
  const past = HALTS.has(state) && !calls.some(isStep) ? [] : through.slice(0, halted === undefined ? undefined : ITEM_STEPS.indexOf(halted));
  return ITEM_STEPS.map((title) => {
    const last = calls.findLast(({ phase }) => phase === title);
    if (last?.outcome === "running") return { title, status: "running" };
    // Not every item is reviewed: tooling is not, nor any item of a run with review off.
    if (title === "Review" && !last && (state === "merged" || state === "green")) return { title, status: "skipped" };
    if ((title === halted && state === "blocked") || last?.outcome === "failed") return { title, status: "failed" };
    return { title, status: past.includes(title) ? "done" : "pending" };
  });
}

/** The item as the loop said last. The progress of a run that ended calls every open item unfinished. */
function stageOf({ state, merge }: ItemFact, halted: string | undefined, trail: Trail): FlowStage {
  if (state === "merged") return "Merged";
  if (state === "green") return merge === undefined ? "To merge" : "Merging";
  if (state === "queued" || state === "later") return "Queue";
  const last = (status: string) => trail.findLast((step) => step.status === status)?.title;
  const at = halted ?? last("running") ?? last("failed") ?? (last("done") ? "Review" : state === "writing" ? "Implement" : "Queue");
  return at as FlowStage;
}

function toneOf({ state, asks, merge }: ItemProgress, trail: Trail, waits: boolean, live: boolean): SwarmTone {
  if (state === "merged") return "merged";
  if (state === "blocked" || state === "handed_over") return "blocked";
  if (live && asks) return "deciding";
  if (live && state === "green" && merge !== undefined) return merge === "ready" ? "waiting" : "working";
  if (live && (trail.some(({ status }) => status === "running") || (state === "writing" && !waits))) return "working";
  return "waiting";
}

/** A few words beside the name of an item. */
function hintOf(item: ItemProgress, tone: SwarmTone, wait: Wait | undefined, open: string[]): string {
  if (tone === "merged") return item.speeds.length > 0 ? `${Math.max(...item.speeds.map(({ ratio }) => ratio)).toFixed(2)}×` : "";
  if (wait?.for) return `${wait.for} is being changed`;
  if (open.length > 0) return `after ${open.join(", ")}`;
  return item.note ?? wait?.why ?? "";
}

/** What a ruling is called: the matter, and what became of it. */
const RULED: Record<RulingFact["kind"], Record<string, string>> = {
  claim: { name: "Claim", go_on: "taken on", give_up: "given up" },
  question: { name: "Question", go_on: "answered", give_up: "given up" },
  stuck: { name: "Stuck", go_on: "goes on another way", accept: "accepted", give_up: "given up" },
  merge: { name: "Merge", accept: "approved", go_on: "sent back", give_up: "refused" },
};
export const rulingName = ({ kind, decision }: Pick<RulingFact, "kind" | "decision">): string => `${RULED[kind].name} ${RULED[kind][decision] ?? decision}`;

/** The areas of a run; one that has none is one area, once its lead has ruled. */
function areasOf({ areas, rulings = [] }: RunFacts, items: SwarmItem[]): AreaView[] {
  const view = (id: string, name: string, its: SwarmItem[], said: RulingFact[]) => ({ id, name, items: its, merged: its.filter(({ tone }) => tone === "merged").length, rulings: said });
  if (areas.length === 0) return rulings.length === 0 ? [] : [view(rulings[0]!.area, "All items", items, rulings)];
  // An item without an area is one of the first, as the loop has it.
  const idOf = ({ areaId }: SwarmItem) => areas.find(({ id }) => id === areaId)?.id ?? areas[0]!.id;
  return areas.map(({ id, name }) => view(id, name, items.filter((item) => idOf(item) === id), rulings.filter(({ area }) => area === id)));
}

function saidOf({ stage, tone, from = "Queue" }: SwarmItem): string {
  if (tone === "deciding") return "an agent decides how it goes on";
  if (tone === "blocked") return `blocked at ${stage}`;
  if (stage === "Queue") return "→ Queue";
  return `${stage === "Merged" ? "To merge" : stage === "To merge" ? "Review" : stage === "Merging" ? "To merge" : from} → ${stage}`;
}

/** What happened last, for the line at the bottom. */
function latestOf(items: readonly SwarmItem[]) {
  const item = items.toSorted((a, b) => a.movedAt.localeCompare(b.movedAt)).at(-1);
  return item && { slug: item.slug, tone: item.tone, at: item.movedAt, said: saidOf(item), value: item.tone === "merged" ? item.hint : "" };
}

/** The state of the run in the toolbar: what somebody has to know first. */
export function badgeOf({ status, interrupted, paused, stopPolicy }: Pick<RunView, "status" | "interrupted" | "paused" | "stopPolicy">, { trunk }: Pick<SpurModel, "trunk">, ending: boolean): { tone: "accent" | "neutral" | "success" | "warning" | "danger"; text: string } {
  if (status === "cancelled") return { tone: "neutral", text: "Canceled" };
  if (status === "completed") return { tone: "success", text: "Completed" };
  if (status === "error") return { tone: "danger", text: interrupted ? "Interrupted" : "Failed" };
  if (paused) return { tone: "warning", text: "Paused" };
  if (ending || stopPolicy) return { tone: "neutral", text: stopPolicy === "after_items" ? "Stopping Items" : stopPolicy === "after_queue" ? "Draining Queue" : "Ending" };
  if (trunk.suite?.ok === false) return { tone: "danger", text: "Trunk Red" };
  return { tone: "accent", text: "Running" };
}

export function buildSpurModel(run: Parameters<typeof runProgress>[0] & Pick<RunView, "saved"> & { pace: Pick<Pace, "waiting"> }) {
  const live = run.status === "running";
  const { facts = noFacts() } = run;
  const areaNames = new Map(facts.areas.map(({ id, name }) => [id, name]));
  const waits = new Map(run.pace.waiting.flatMap(({ why, items }) => items.map(({ slug, ...wait }): [string, Wait] => [slug, { why, ...wait }])));
  const callsOf = Map.groupBy(run.agents, ({ item }) => item);

  const items = runProgress(run).items.map((item): SwarmItem => {
    const { slug, state, area, after = [], note, attempt } = item;
    const calls = callsOf.get(slug) ?? [];
    const halted = haltedAt(state, calls);
    const trail = trailOf(item, calls, halted);
    const open = after.filter((one) => facts.items[one]?.state !== "merged");
    const waiting = waits.get(slug);
    const wait = waiting && waiting.for === undefined && state === "queued" && open.length > 0 ? { ...waiting, why: open.join(", ") } : waiting;
    const tone = toneOf(item, trail, wait !== undefined, live);
    const last = calls.at(-1);
    return {
      slug,
      area: area && (areaNames.get(area) ?? area),
      areaId: area,
      rulings: facts.rulings?.filter((ruling) => ruling.slug === slug) ?? [],
      stage: stageOf(facts.items[slug]!, halted, trail),
      tone,
      hint: hintOf(item, tone, wait, open),
      note,
      wait,
      decision: item.asks ? undefined : item.decision,
      movedAt: last !== undefined && last.startedAt > item.since ? last.startedAt : item.since,
      after,
      gates: speeds(item),
      attempt,
      trail,
      from: calls.findLast(({ phase }) => phase !== last?.phase)?.phase,
    };
  }).toSorted((a, b) => a.slug.localeCompare(b.slug));

  const gates = items.flatMap((item) => item.gates).filter(({ met }) => met !== undefined);
  return {
    items,
    /** How many items are in each state. */
    counts: Object.fromEntries(Object.keys(TONE_NAMES).map((tone) => [tone, items.filter((item) => item.tone === tone).length])) as Record<SwarmTone, number>,
    stages: FLOW_STAGES.map((name) => ({ name, items: items.filter(({ stage }) => stage === name) })),
    areas: areasOf(facts, items),
    /** What the chief of staff reported, the newest first. */
    reports: facts.reports?.toReversed() ?? [],
    /** Speed gates met, of those measured. */
    gates: { met: gates.filter(({ met }) => met).length, measured: gates.length },
    sentBack: items.filter(({ attempt, tone }) => attempt > 1 && tone !== "merged").length,
    trunk: { name: (run.saved?.args as { target_branch?: string } | undefined)?.target_branch || "trunk", suite: facts.suite },
    latest: latestOf(items),
  };
}

export type SpurModel = ReturnType<typeof buildSpurModel>;
