/**
 * Where the time and the tokens of a run went, read from its journal alone:
 * per step, per item, per kind of command and per compute job. It works while
 * the run goes on and long after it, with no `tack web` up.
 *
 * An agent's time is cut in two: at least one command was running (`tools`,
 * of it `jobs` while it followed a compute job), or none was, and then it was
 * the model's (`model`). A journal of an older Tack has the times of the steps
 * and nothing inside them.
 */
import type { AgentProfile, Tokens, ToolUse } from "@tack/devkit";
import type { Written } from "./loop/journal.js";
import type { Advice } from "./loop/tuning.js";
import { table } from "./report.js";

/** Following a compute job, as `detailOf` names it. */
const JOB_WAIT = "molq job wait";

/** One agent that ended. */
export interface Call {
  label: string;
  step: string;
  item?: string;
  from: number;
  ms: number;
  waitMs: number;
  answered: boolean;
  profile?: AgentProfile;
}

export interface Part {
  name: string;
  agents: number;
  /** Ended without an answer: what they did was done again or lost. */
  unanswered: number;
  minutes: number;
  /** Undefined where no agent told. */
  modelMin?: number;
  toolMin?: number;
  jobMin?: number;
  /** Until there was a place for it. */
  waitMin: number;
  requests: number;
  tokens: Tokens;
  /** The most that one request read. */
  peak: number;
}

export interface ItemPart extends Part {
  /** From its first agent to the end of its last. */
  wallMin: number;
  /** Of that, the time no agent worked on it. */
  idleMin: number;
  outcome?: string;
}

export interface JobPart {
  kind: string;
  jobs: number;
  failed: number;
  queueMin: number;
  runMin: number;
}

export interface Profile {
  wallMin: number;
  whole: Part;
  /** Agents that tell nothing about their inside: an older Tack, or a provider that does not. */
  untold: number;
  /** Agents still at work: they are in nothing below. */
  going: string[];
  steps: Part[];
  items: ItemPart[];
  tools: (ToolUse & { name: string })[];
  jobs: JobPart[];
  /** The agents that read the most. */
  heaviest: Part[];
  /** What the chief told the agents of a step while the run went, and whether it helped. */
  advice: Advice[];
}

const MIN = 60_000;

export function callsOf(entries: readonly Written[]): { done: Call[]; going: string[] } {
  const open = new Map<string, number>();
  const done: Call[] = [];
  for (const entry of entries) {
    const at = Date.parse(entry.at);
    if (entry.e === "begin") open.set(entry.key, at);
    else if (entry.e === "refused") open.delete(entry.key);
    else if (entry.e === "spent") {
      open.delete(entry.key);
      done.push({ label: entry.label, step: entry.label.split("-")[0]!, ...(entry.item !== undefined && { item: entry.item }), from: at - entry.ms, ms: entry.ms, waitMs: entry.waitMs, answered: entry.answered, ...(entry.profile !== undefined && { profile: entry.profile }) });
    } else if (entry.e === "answer") {
      const from = open.get(entry.key);
      if (from === undefined) continue;
      open.delete(entry.key);
      const [slug, , label = entry.key.split(":")[0]!] = entry.key.split("/");
      done.push({ label, step: label.split(/[-:]/)[0]!, ...(entry.key.includes("/") && { item: slug! }), from, ms: at - from, waitMs: 0, answered: true });
    } else if (entry.e === "run") open.clear(); // The process that asked them is gone.
  }
  return { done, going: [...open.keys()] };
}

function part(name: string, of: readonly Call[]): Part {
  const sum = (value: (call: Call) => number): number => of.reduce((all, call) => all + value(call), 0);
  const told = of.flatMap(({ profile }) => (profile === undefined ? [] : [profile]));
  const inside = (value: (profile: AgentProfile) => number): number => told.reduce((all, profile) => all + value(profile), 0);
  return {
    name,
    agents: of.length,
    unanswered: of.filter((call) => !call.answered).length,
    minutes: sum((call) => call.ms) / MIN,
    ...(told.length > 0 && {
      modelMin: inside((p) => p.ms - p.toolMs) / MIN,
      toolMin: inside((p) => p.toolMs) / MIN,
      jobMin: inside((p) => Math.min(p.tools[JOB_WAIT]?.ms ?? 0, p.toolMs)) / MIN,
    }),
    waitMin: sum((call) => call.waitMs) / MIN,
    requests: inside((p) => p.requests),
    tokens: { input: inside((p) => p.tokens.input), cached: inside((p) => p.tokens.cached), output: inside((p) => p.tokens.output) },
    peak: Math.max(0, ...told.map((p) => p.peak)),
  };
}

/** How long at least one of them was at work. */
function busy(of: readonly Call[]): number {
  let ms = 0;
  let until = 0;
  for (const { from, ms: took } of [...of].sort((a, b) => a.from - b.from)) {
    ms += Math.max(0, from + took - Math.max(from, until));
    until = Math.max(until, from + took);
  }
  return ms;
}

export function profileOf(entries: readonly Written[]): Profile {
  const { done, going } = callsOf(entries);
  const told = done.filter((call) => call.profile !== undefined);
  const outcome = new Map(entries.flatMap((entry) => (entry.e === "settled" ? [[entry.settled.slug, entry.retry === undefined ? entry.settled.outcome : "goes on"] as const] : [])));
  const tools = new Map<string, ToolUse>();
  for (const { profile } of told) {
    for (const [name, use] of Object.entries(profile!.tools)) {
      const all = tools.get(name) ?? { calls: 0, failed: 0, ms: 0, chars: 0 };
      tools.set(name, { calls: all.calls + use.calls, failed: all.failed + use.failed, ms: all.ms + use.ms, chars: all.chars + use.chars });
    }
  }
  const samples = entries.flatMap((entry) => (entry.e === "resource" ? [entry.sample] : []));
  // An agent may report a job twice.
  const jobs = [...new Map(samples.map((sample, n) => [sample.jobRef ?? n, sample])).values()];
  const by = <T>(rows: T[], value: (row: T) => number): T[] => rows.sort((a, b) => value(b) - value(a));
  const at = entries.map((entry) => Date.parse(entry.at));
  return {
    wallMin: at.length === 0 ? 0 : (Math.max(...at) - Math.min(...at)) / MIN,
    whole: part("whole run", done),
    untold: done.length - told.length,
    going,
    steps: by([...Map.groupBy(done, (call) => call.step)].map(([step, of]) => part(step, of)), (row) => row.minutes),
    items: by([...Map.groupBy(done.filter((call) => call.item !== undefined), (call) => call.item!)].map(([slug, of]): ItemPart => {
      const wall = Math.max(...of.map((call) => call.from + call.ms)) - Math.min(...of.map((call) => call.from));
      const ended = outcome.get(slug);
      return { ...part(slug, of), wallMin: wall / MIN, idleMin: (wall - busy(of)) / MIN, ...(ended !== undefined && { outcome: ended }) };
    }), (row) => row.minutes),
    tools: by([...tools].map(([name, use]) => ({ name, ...use })), (row) => row.ms),
    jobs: by([...Map.groupBy(jobs, (sample) => sample.taskClass)].map(([kind, of]): JobPart => ({
      kind,
      jobs: of.length,
      failed: of.filter((sample) => sample.outcome !== "ok").length,
      queueMin: of.reduce((sum, sample) => sum + (sample.queueS ?? 0), 0) / 60,
      runMin: of.reduce((sum, sample) => sum + (sample.runS ?? 0), 0) / 60,
    })), (row) => row.runMin),
    heaviest: by(told.map((call) => part(call.label, [call])), (row) => row.tokens.input).slice(0, 8),
    advice: entries.findLast((entry) => entry.e === "tuned")?.advice ?? [],
  };
}

const n = (value: number | undefined): string => (value === undefined ? "-" : value < 10 ? value.toFixed(1) : String(Math.round(value)));
const count = (value: number): string => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1000 ? `${Math.round(value / 1000)}k` : String(value));
const share = (value: number, of: number): string => (of === 0 ? "-" : `${Math.round((100 * value) / of)}%`);

const HEAD = ["agents", "min", "model", "tools", "of it jobs", "for a place", "requests", "read", "cached", "written", "largest"];
const cells = (row: Part): string[] => [
  `${row.agents}${row.unanswered > 0 ? ` (${row.unanswered} lost)` : ""}`, n(row.minutes), n(row.modelMin), n(row.toolMin), n(row.jobMin), n(row.waitMin),
  String(row.requests), count(row.tokens.input), share(row.tokens.cached, row.tokens.input), count(row.tokens.output), count(row.peak),
];

/** The steps, the dearest first. */
export const stepTable = (p: Profile): string => table(["step", ...HEAD], p.steps.map((row) => [row.name, ...cells(row)]));

export function renderProfile(p: Profile): string {
  const { whole } = p;
  const inside = whole.toolMin === undefined || whole.modelMin === undefined || whole.jobMin === undefined ? undefined : { tool: whole.toolMin, model: whole.modelMin, job: whole.jobMin };
  const merged = p.items.filter((item) => item.outcome === "merged").length;
  return [
    `${n(p.wallMin)} min from first to last entry; ${whole.agents} agents worked ${n(whole.minutes)} min${merged > 0 ? `, ${n(whole.minutes / merged)} for each of the ${merged} merged items` : ""}`,
    ...(inside === undefined ? [] : [`of the agents' time: the model ${share(inside.model, inside.model + inside.tool)}, commands and tools ${share(inside.tool, inside.model + inside.tool)} (following jobs ${share(inside.job, inside.model + inside.tool)})`]),
    `tokens: ${count(whole.tokens.input)} read (${share(whole.tokens.cached, whole.tokens.input)} from the cache, ${count(whole.tokens.input - whole.tokens.cached)} new), ${count(whole.tokens.output)} written, in ${whole.requests} requests${merged > 0 ? `; ${count(Math.round((whole.tokens.input + whole.tokens.output) / merged))} per merged item` : ""}`,
    ...(p.untold > 0 ? [`${p.untold} of the agents did not say what they did inside: an older Tack or another provider; only their times count here`] : []),
    ...(p.going.length > 0 ? [`still at work, not counted: ${p.going.join(", ")}`] : []),
    "",
    stepTable(p),
    ...(p.items.length === 0 ? [] : ["", table(["item", "ended", "first to last", "nobody on it", ...HEAD], p.items.map((row) => [row.name, row.outcome ?? "-", n(row.wallMin), n(row.idleMin), ...cells(row)]))]),
    ...(p.tools.length === 0 ? [] : ["", table(["command or tool", "calls", "failed", "min", "printed"], p.tools.slice(0, 25).map((row) => [row.name, String(row.calls), String(row.failed), n(row.ms / MIN), count(row.chars)]))]),
    ...(p.jobs.length === 0 ? [] : ["", table(["compute jobs", "jobs", "failed", "queued min", "ran min"], p.jobs.map((row) => [row.kind, String(row.jobs), String(row.failed), n(row.queueMin), n(row.runMin)]))]),
    ...(p.heaviest.length === 0 ? [] : ["", table(["agents that read most", ...HEAD], p.heaviest.map((row) => [row.name, ...cells(row)]))]),
    "",
  ].join("\n");
}
