/**
 * Where the time and the tokens of a run went, read from its journal alone:
 * per step, per item, per kind of command and per compute job. It works while
 * the run goes on and long after it, with no `tack web` up.
 *
 * An agent's time is cut in two: at least one command was running (`tools`,
 * of it `jobs` while it followed a compute job), or none was, and then it was
 * the model's (`model`).
 */
import type { AgentProfile, ToolUse } from "@tack/devkit";
import type { Entry, Written } from "./loop/journal.js";
import { table } from "./report.js";
import { MIN, sum } from "./stats.js";

/** Following a compute job, as `detailOf` names it. */
const JOB_WAIT = "molq job wait";

/** One agent that ended. */
export interface Call extends Extract<Entry, { e: "spent" }> {
  step: string;
  from: number;
}

/** The agents that ended, and the keys of those still at work. */
export function callsOf(entries: readonly Written[]): { done: Call[]; going: string[] } {
  const going = new Set<string>();
  const done: Call[] = [];
  for (const entry of entries) {
    if (entry.e === "run") going.clear(); // The process that asked them is gone.
    else if (entry.e === "begin") going.add(entry.key);
    else if (entry.e === "refused") going.delete(entry.key);
    else if (entry.e === "spent") {
      going.delete(entry.key);
      done.push({ ...entry, step: entry.label.split("-")[0]!, from: Date.parse(entry.at) - entry.ms });
    }
  }
  return { done, going: [...going] };
}

function part(name: string, of: readonly Call[]) {
  const told = of.flatMap(({ profile }) => profile ?? []);
  const inside = (value: (profile: AgentProfile) => number): number => sum(told, value);
  /** Undefined where no agent told. */
  const minutes = (value: (profile: AgentProfile) => number) => (told.length > 0 ? inside(value) / MIN : undefined);
  return {
    name,
    agents: of.length,
    /** Ended without an answer: what they did was done again or lost. */
    unanswered: of.filter((call) => !call.answered).length,
    minutes: sum(of, (call) => call.ms) / MIN,
    modelMin: minutes((p) => p.ms - p.toolMs),
    toolMin: minutes((p) => p.toolMs),
    jobMin: minutes((p) => Math.min(p.tools[JOB_WAIT]?.ms ?? 0, p.toolMs)),
    /** Until there was a place for it. */
    waitMin: sum(of, (call) => call.waitMs) / MIN,
    requests: inside((p) => p.requests),
    tokens: { input: inside((p) => p.tokens.input), cached: inside((p) => p.tokens.cached), output: inside((p) => p.tokens.output) },
    /** The most that one request read. */
    peak: Math.max(0, ...told.map((p) => p.peak)),
  };
}

type Part = ReturnType<typeof part>;

/** From the first agent of an item to the end of its last, and how much of that nobody worked on it. */
function wallOf(of: readonly Call[]) {
  const spans = of.map(({ from, ms }) => ({ from, to: from + ms })).sort((a, b) => a.from - b.from);
  let [idle, until] = [0, spans[0]!.from];
  for (const { from, to } of spans) {
    idle += Math.max(0, from - until);
    until = Math.max(until, to);
  }
  return { wallMin: (until - spans[0]!.from) / MIN, idleMin: idle / MIN };
}

export type Profile = ReturnType<typeof profileOf>;

export function profileOf(entries: readonly Written[]) {
  const { done, going } = callsOf(entries);
  const told = done.filter((call) => call.profile !== undefined);
  const outcome = new Map(entries.flatMap((entry) => (entry.e === "settled" ? [[entry.settled.slug, entry.retry === undefined ? entry.settled.outcome : "goes on"] as const] : [])));
  const samples = entries.flatMap((entry) => (entry.e === "resource" ? [entry.sample] : []));
  // An agent may report a job twice.
  const jobs = [...new Map(samples.map((sample, n) => [sample.jobRef ?? n, sample])).values()];
  const groups = <T, R>(of: readonly T[], name: (one: T) => string | undefined, row: (name: string, own: T[]) => R, most: (row: R) => number): R[] =>
    [...Map.groupBy(of, name)].flatMap(([key, own]) => (key === undefined ? [] : [row(key, own)])).sort((a, b) => most(b) - most(a));
  return {
    wallMin: entries.length === 0 ? 0 : (Date.parse(entries.at(-1)!.at) - Date.parse(entries[0]!.at)) / MIN,
    whole: part("whole run", done),
    /** Agents of a provider that tells nothing about their inside. */
    untold: done.length - told.length,
    /** Agents still at work: they are in nothing below. */
    going,
    steps: groups(done, (call) => call.step, part, (row) => row.minutes),
    items: groups(done, (call) => call.item, (slug, of) => ({ ...part(slug, of), ...wallOf(of), outcome: outcome.get(slug) }), (row) => row.minutes),
    tools: groups(told.flatMap(({ profile }) => Object.entries(profile!.tools)), ([name]) => name, (name, uses) => {
      const total = (key: keyof ToolUse) => sum(uses, ([, use]) => use[key]);
      return { name, calls: total("calls"), failed: total("failed"), ms: total("ms"), chars: total("chars") };
    }, (row) => row.ms),
    jobs: groups(jobs, (sample) => sample.taskClass, (kind, of) => ({
      kind,
      jobs: of.length,
      failed: of.filter((sample) => sample.outcome !== "ok").length,
      queueMin: sum(of, (sample) => sample.queueS ?? 0) / 60,
      runMin: sum(of, (sample) => sample.runS ?? 0) / 60,
    }), (row) => row.runMin),
    /** The agents that read the most. */
    heaviest: told.map((call) => part(call.label, [call])).sort((a, b) => b.tokens.input - a.tokens.input).slice(0, 8),
    /** What the chief told the agents of a step while the run went, and whether it helped. */
    advice: entries.findLast((entry) => entry.e === "tuned")?.advice ?? [],
  };
}

const n = (value: number | undefined): string => (value === undefined ? "-" : value < 10 ? value.toFixed(1) : String(Math.round(value)));
const count = (value: number): string => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1000 ? `${Math.round(value / 1000)}k` : String(value));
const share = (value: number, of: number): string => (of === 0 ? "-" : `${Math.round((100 * value) / of)}%`);

const HEAD = ["agents", "min", "model", "tools", "of it jobs", "for a place", "requests", "read", "cached", "written", "largest"];
const cells = ({ agents, unanswered, minutes, modelMin, toolMin, jobMin, waitMin, requests, tokens, peak }: Part): string[] => [
  `${agents}${unanswered > 0 ? ` (${unanswered} lost)` : ""}`, n(minutes), n(modelMin), n(toolMin), n(jobMin), n(waitMin),
  String(requests), count(tokens.input), share(tokens.cached, tokens.input), count(tokens.output), count(peak),
];

/** The steps, the dearest first. */
export const stepTable = (p: Profile): string => table(["step", ...HEAD], p.steps.map((row) => [row.name, ...cells(row)]));

export function renderProfile(p: Profile): string {
  const { agents, minutes, modelMin = 0, toolMin = 0, jobMin = 0, tokens, requests } = p.whole;
  const inside = modelMin + toolMin;
  const merged = p.items.filter((item) => item.outcome === "merged").length;
  const list = (head: string[], rows: string[][]) => (rows.length === 0 ? [] : ["", table(head, rows)]);
  return [
    `${n(p.wallMin)} min from first to last entry; ${agents} agents worked ${n(minutes)} min${merged > 0 ? `, ${n(minutes / merged)} for each of the ${merged} merged items` : ""}`,
    ...(p.untold === agents ? [] : [`of the agents' time: the model ${share(modelMin, inside)}, commands and tools ${share(toolMin, inside)} (following jobs ${share(jobMin, inside)})`]),
    `tokens: ${count(tokens.input)} read (${share(tokens.cached, tokens.input)} from the cache, ${count(tokens.input - tokens.cached)} new), ${count(tokens.output)} written, in ${requests} requests${merged > 0 ? `; ${count(Math.round((tokens.input + tokens.output) / merged))} per merged item` : ""}`,
    ...(p.untold > 0 ? [`${p.untold} of the agents did not say what they did inside, as providers other than Codex do not: only their times count here`] : []),
    ...(p.going.length > 0 ? [`still at work, not counted: ${p.going.join(", ")}`] : []),
    "",
    stepTable(p),
    ...list(["item", "ended", "first to last", "nobody on it", ...HEAD], p.items.map((row) => [row.name, row.outcome ?? "-", n(row.wallMin), n(row.idleMin), ...cells(row)])),
    ...list(["command or tool", "calls", "failed", "min", "printed"], p.tools.slice(0, 25).map((row) => [row.name, String(row.calls), String(row.failed), n(row.ms / MIN), count(row.chars)])),
    ...list(["compute jobs", "jobs", "failed", "queued min", "ran min"], p.jobs.map((row) => [row.kind, String(row.jobs), String(row.failed), n(row.queueMin), n(row.runMin)])),
    ...list(["agents that read most", ...HEAD], p.heaviest.map((row) => [row.name, ...cells(row)])),
    "",
  ].join("\n");
}
