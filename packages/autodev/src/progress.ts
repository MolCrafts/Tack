/**
 * How far an autodev run has come, read from what the run reported: the
 * engine's agent calls, whose labels name the item and the step
 * (`impl-<slug>`, `port-<slug>-<backend>`, `optimize-<slug>-<round>`, ...),
 * and the loop's log lines (`census w<n>: ... (gaps N, taking a, b (continued))`,
 * `<slug>: green (...)`). Nothing here is stored; the Autodev views and the
 * progress samples the recorder writes for molab both come from this.
 *
 * A run with a continuous pool ("census rounds ≤ N" in its first line) has no
 * waves: its progress is over every item the run took. In older runs it is
 * that of the current wave.
 *
 * Every journal phase task gets the progress of the current wave. The item
 * steps count items through that step; Bootstrap, Verifier, Census, Deliver,
 * Retro, Cleanup and Ledger count their one call.
 */
import type { RunAgent, RunView } from "./runs.js";

export type PhaseStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface PhaseProgress {
  phase: string;
  /** The wave this progress is for; 0 for Bootstrap. */
  wave: number;
  current: number;
  total: number;
  unit: "items" | "calls" | "steps";
  status: PhaseStatus;
  startedAt?: string;
  /** Set once nothing in this phase is still running. */
  endedAt?: string;
}

export interface Speed {
  backend: string;
  /** How many times faster than `than` (below 1: slower). */
  ratio: number;
  than: "oracle" | "cpu";
}

export interface ItemProgress {
  slug: string;
  wave: number;
  /** Carried over from an earlier wave on its kept branch. */
  continued: boolean;
  /** The loop's verdict for this wave, once logged. */
  verdict?: "green" | "continuing" | "blocked";
  note?: string;
  attempt?: number;
  speeds: Speed[];
  /** The speedup over the oracle each backend needed. */
  needs: Record<string, number>;
  /** The run's own result, once it ended: what became of the item. */
  final?: "landed" | "blocked" | "unfinished";
  /** The steps the item is through in its wave. */
  through: string[];
  /** Its agent calls in its wave, by `seq`. */
  calls: number[];
}

/** Where an agent call belongs: the phase its label names (else its own `phase`), and its wave. */
export interface CallPlace {
  seq: number;
  phase?: string;
  wave: number;
  item?: string;
}

export interface RunProgress {
  wave: number;
  maxWaves?: number;
  backends: { name: string; where: string }[];
  phases: PhaseProgress[];
  items: ItemProgress[];
  calls: CallPlace[];
}

/** The steps every item goes through, in order, and the label prefix of their calls. */
const ITEM_STEPS: readonly { phase: string; prefixes: readonly string[] }[] = [
  { phase: "Research", prefixes: ["research"] },
  { phase: "Implement", prefixes: ["impl"] },
  { phase: "Port", prefixes: ["port"] },
  { phase: "Verify", prefixes: ["verify", "repair"] },
  { phase: "Review", prefixes: ["review", "recheck"] },
  { phase: "Optimize", prefixes: ["optimize", "revert"] },
  { phase: "Simplify", prefixes: ["simplify", "confirm"] },
];
/** Steps an item may take again (another backend, another round): only a later step or the verdict says it is through. */
const REPEATED = new Set(["Port", "Verify", "Review", "Optimize"]);
/** One call per run, named by label. */
const RUN_STEPS: Readonly<Record<string, string>> = { Bootstrap: "bootstrap", Verifier: "verifier" };
/** One call per wave, named by label. */
const WAVE_STEPS: Readonly<Record<string, string>> = { Census: "census", Deliver: "deliver", Retro: "retro", Cleanup: "cleanup", Ledger: "ledger" };
const LABEL_PHASE: ReadonlyMap<string, string> = new Map([
  ...Object.entries({ ...RUN_STEPS, ...WAVE_STEPS }).map(([phase, prefix]) => [prefix, phase] as [string, string]),
  ...ITEM_STEPS.flatMap((step) => step.prefixes.map((prefix) => [prefix, step.phase] as [string, string])),
]);

const SETUP = /^target .+, (?:merge|pr) into \S+, backends (.+?),(?: staff \d+,)?(?: agents \d+,)? (waves|census rounds) (?:≤ (\d+)|unlimited)$/;
const CENSUS = /^census w(\d+): .* \(gaps [^,]+, taking (.*)\)$/;
const SPEED = /(\w+) ([\d.]+)x (faster|slower) than (oracle|cpu)/g;
/** A place taken by an item: its next attempt starts, so the last verdict no longer holds. */
const WRITING = /^writing (\S+?)(?: \(attempt (\d+)\))?: /;
const NEEDS = /\(needs (.*?) faster than oracle\)/;

const round2 = (value: number) => Math.round(value * 100) / 100;

function speedsOf(note: string): { speeds: Speed[]; needs: Record<string, number> } {
  const needsText = NEEDS.exec(note)?.[1] ?? "";
  const measured = needsText === "" ? note : note.replace(NEEDS, "");
  const speeds = [...measured.matchAll(SPEED)].map(([, backend, value, way, than]) => ({
    backend: backend!,
    ratio: round2(way === "faster" ? Number(value) : 1 / Number(value)),
    than: than as Speed["than"],
  }));
  const needs = Object.fromEntries([...needsText.matchAll(/(\w+) ([\d.]+)x/g)].map(([, backend, value]) => [backend!, Number(value)]));
  return { speeds, needs };
}

function verdictOf(rest: string): Pick<ItemProgress, "verdict" | "note" | "attempt"> {
  const green = /^green \((.*)\)$/.exec(rest);
  if (green) return { verdict: "green", note: green[1]! };
  const again = /^continues next(?: wave)? \(attempt (\d+)\/\d+\): (.*)$/.exec(rest);
  if (again) return { verdict: "continuing", attempt: Number(again[1]), note: again[2]! };
  return { verdict: "blocked", note: rest };
}

/** The wave each call belongs to: the census before it (calls are numbered in start order). */
function wavesOf(agents: readonly RunAgent[]): Map<number, number> {
  const bySeq = new Map<number, number>();
  let wave = 0;
  for (const agent of [...agents].sort((a, b) => a.seq - b.seq)) {
    const census = /^census-w(\d+)$/.exec(agent.label);
    if (census) wave = Number(census[1]);
    bySeq.set(agent.seq, wave);
  }
  return bySeq;
}

/** The item a step call is for, among the wave's items; longest slug first so `a-b` is not taken for `a`. */
function itemOf(label: string, prefixes: readonly string[], slugs: readonly string[]): string | undefined {
  for (const prefix of prefixes) {
    for (const slug of [...slugs].sort((a, b) => b.length - a.length)) {
      const head = `${prefix}-${slug}`;
      if (label === head || label.startsWith(`${head}-`)) return slug;
    }
  }
  return undefined;
}

function span(calls: readonly RunAgent[]): Pick<PhaseProgress, "startedAt" | "endedAt"> {
  if (calls.length === 0) return {};
  const startedAt = calls.map((c) => c.startedAt).sort()[0]!;
  if (calls.some((c) => c.outcome === "running")) return { startedAt };
  return { startedAt, endedAt: calls.map((c) => c.endedAt ?? c.startedAt).sort().at(-1)! };
}

function statusOf(run: Pick<RunView, "status">, calls: readonly RunAgent[], current: number, total: number): PhaseStatus {
  const live = calls.some((c) => c.outcome === "running");
  if (run.status === "running") return live ? "running" : total > 0 && current >= total ? "completed" : "pending";
  if (live) return run.status === "completed" ? "completed" : "failed";
  return total > 0 && current >= total ? "completed" : "skipped";
}

function finalOf(value: unknown): Map<string, NonNullable<ItemProgress["final"]>> {
  const final = new Map<string, NonNullable<ItemProgress["final"]>>();
  if (typeof value !== "object" || value === null) return final;
  const v = value as { landed?: unknown; blocked?: unknown; unfinished?: unknown; handed_over?: unknown };
  const slugs = (list: unknown) => (Array.isArray(list) ? list.map((entry) => (typeof entry === "string" ? entry : (entry as { slug?: unknown })?.slug)).filter((s): s is string => typeof s === "string") : []);
  for (const slug of slugs(v.landed)) final.set(slug, "landed");
  for (const slug of slugs(v.blocked)) final.set(slug, "blocked");
  // Handed over: green, but a person has to merge it.
  for (const slug of [...slugs(v.unfinished), ...slugs(v.handed_over)]) final.set(slug, "unfinished");
  return final;
}

export function runProgress(run: Pick<RunView, "phases" | "agents" | "lines" | "status" | "value">): RunProgress {
  if (run.phases[0]?.title === "Discovery" || run.phases[0]?.title === "Restore") {
    const entered = run.lines.filter((l) => l.kind === "phase");
    const phases = run.phases.map(({ title }): PhaseProgress => {
      const index = entered.findLastIndex((l) => l.text === title);
      const at = entered[index];
      const last = index === entered.length - 1;
      const status: PhaseStatus = !at
        ? run.status === "running"
          ? "pending"
          : "skipped"
        : !last || run.status === "completed"
          ? "completed"
          : run.status === "running"
            ? "running"
            : run.status === "cancelled"
              ? "skipped"
              : "failed";
      return {
        phase: title,
        wave: 0,
        current: status === "completed" ? 1 : 0,
        total: 1,
        unit: "steps",
        status,
        ...(at && { startedAt: at.at, endedAt: entered[index + 1]?.at }),
      };
    });
    return {
      wave: 0,
      backends: [],
      phases,
      items: [],
      calls: run.agents.map((a) => ({ seq: a.seq, phase: a.phase, wave: 0 })),
    };
  }
  let maxWaves: number | undefined;
  let backends: RunProgress["backends"] = [];
  const items: ItemProgress[] = [];
  let wave = 0;
  let continuous = false;
  for (const line of run.lines) {
    if (line.kind !== "log") continue;
    const setup = SETUP.exec(line.text);
    if (setup) {
      backends = [...setup[1]!.matchAll(/(\w+) \(([\w-]+)\)/g)].map(([, name, where]) => ({ name: name!, where: where! }));
      continuous = setup[2] === "census rounds";
      maxWaves = setup[3] === undefined ? undefined : Number(setup[3]);
      continue;
    }
    const census = CENSUS.exec(line.text);
    if (census) {
      wave = Number(census[1]);
      const taking = census[2]!.trim();
      if (taking !== "none" && taking !== "") {
        for (const entry of taking.split(", ")) {
          const continued = entry.endsWith(" (continued)");
          items.push({ slug: continued ? entry.slice(0, -" (continued)".length) : entry, wave, continued, speeds: [], needs: {}, through: [], calls: [] });
        }
      }
      continue;
    }
    const writing = continuous ? WRITING.exec(line.text) : null;
    if (writing) {
      const item = items.find((entry) => entry.slug === writing[1]);
      if (item !== undefined) {
        delete item.verdict;
        delete item.note;
        if (writing[2] !== undefined) item.attempt = Number(writing[2]);
      } else items.push({ slug: writing[1]!, wave, continued: false, speeds: [], needs: {}, through: [], calls: [] });
      continue;
    }
    const own = items.filter((item) => continuous || item.wave === wave).sort((a, b) => b.slug.length - a.slug.length).find((item) => line.text.startsWith(`${item.slug}: `));
    if (own !== undefined && own.verdict === undefined) Object.assign(own, verdictOf(line.text.slice(own.slug.length + 2)), speedsOf(line.text));
  }
  // The census line names a wave's items; a census still running has not, but its call already opened the wave.
  const waveOf = wavesOf(run.agents);
  wave = Math.max(wave, ...waveOf.values(), 0);

  const final = finalOf(run.value);
  for (const [slug, state] of final) {
    const latest = items.filter((item) => item.slug === slug).at(-1);
    if (latest !== undefined) latest.final = state;
  }

  const inWave = items.filter((item) => continuous || item.wave === wave);
  const slugs = inWave.map((item) => item.slug);
  const waveCalls = run.agents.filter((agent) => (continuous ? waveOf.get(agent.seq) !== 0 : waveOf.get(agent.seq) === wave));
  const stepCalls = new Map(ITEM_STEPS.map((step) => [step.phase, waveCalls.filter((agent) => itemOf(agent.label, step.prefixes, slugs) !== undefined && step.prefixes.some((p) => agent.label.startsWith(`${p}-`)))]));
  const through = (item: ItemProgress, index: number): boolean => {
    if (item.verdict !== undefined) return true;
    const step = ITEM_STEPS[index]!;
    if (step.phase === "Research" && item.continued) return true;
    const mine = (phase: string) => stepCalls.get(phase)!.filter((agent) => itemOf(agent.label, ITEM_STEPS.find((s) => s.phase === phase)!.prefixes, slugs) === item.slug);
    if (ITEM_STEPS.slice(index + 1).some((later) => mine(later.phase).length > 0)) return true;
    const calls = mine(step.phase);
    return !REPEATED.has(step.phase) && calls.length > 0 && calls.every((c) => c.outcome !== "running");
  };

  const phases = run.phases.map(({ title }): PhaseProgress => {
    const once = RUN_STEPS[title];
    if (once !== undefined) {
      const calls = run.agents.filter((agent) => agent.label === once);
      const current = calls.filter((c) => c.outcome !== "running").length > 0 ? 1 : 0;
      return { phase: title, wave: 0, current, total: 1, unit: "calls", status: statusOf(run, calls, current, 1), ...span(calls) };
    }
    const prefix = WAVE_STEPS[title];
    if (prefix !== undefined && continuous) {
      const calls = waveCalls.filter((agent) => agent.label.startsWith(`${prefix}-w`));
      const current = calls.filter((c) => c.outcome !== "running").length;
      return { phase: title, wave, current, total: calls.length, unit: "calls", status: statusOf(run, calls, current, calls.length), ...span(calls) };
    }
    if (prefix !== undefined) {
      const calls = waveCalls.filter((agent) => agent.label === `${prefix}-w${wave}`);
      const total = wave > 0 ? 1 : 0;
      const current = calls.some((c) => c.outcome !== "running") ? 1 : 0;
      return { phase: title, wave, current, total, unit: "calls", status: statusOf(run, calls, current, total), ...span(calls) };
    }
    const index = ITEM_STEPS.findIndex((step) => step.phase === title);
    if (index === -1) return { phase: title, wave, current: 0, total: 0, unit: "calls", status: statusOf(run, [], 0, 0) };
    const calls = stepCalls.get(title)!;
    const current = inWave.filter((item) => through(item, index)).length;
    return { phase: title, wave, current, total: inWave.length, unit: "items", status: statusOf(run, calls, current, inWave.length), ...span(calls) };
  });

  for (const item of inWave) item.through = ITEM_STEPS.filter((_, index) => through(item, index)).map((step) => step.phase);
  for (const item of items.filter((entry) => !inWave.includes(entry))) item.through = ITEM_STEPS.map((step) => step.phase);
  const calls = run.agents.map((agent): CallPlace => {
    const callWave = waveOf.get(agent.seq) ?? 0;
    const near = (entry: ItemProgress) => (continuous ? callWave > 0 : entry.wave === callWave);
    const phase = LABEL_PHASE.get(agent.label.split("-")[0]!) ?? agent.phase;
    const step = ITEM_STEPS.find((entry) => entry.phase === phase);
    const item = step && itemOf(agent.label, step.prefixes, items.filter(near).map((entry) => entry.slug));
    const owner = item === undefined ? undefined : items.find((entry) => near(entry) && entry.slug === item)!;
    owner?.calls.push(agent.seq);
    return { seq: agent.seq, ...(phase !== undefined && { phase }), wave: owner?.wave ?? callWave, ...(item !== undefined && { item }) };
  });

  return { wave, ...(maxWaves !== undefined && { maxWaves }), backends, phases, items, calls };
}
