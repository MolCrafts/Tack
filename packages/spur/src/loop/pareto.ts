/**
 * Spur's resource brain: `molq` only submits jobs and captures raw streams,
 * while Spur reads the logs of the ordinary jobs, the whole project's, to learn the Pareto frontier of
 * `(wall_latency = queue + run, compute_cost)` per task class & backend.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { pickCluster, pressures, type ClusterStatus } from "./throttle.js";
import type { ResourceLogEntry } from "./types.js";

export type ResourceClass = "build" | "test" | "bench" | "verify" | "port" | "custom";
export type ResourceOutcome = "ok" | "oom" | "timeout" | "gpu_idle" | "overqueued" | "failed";

export interface ResourcePoint {
  cluster?: string;
  cpus: number;
  memory_gib: number;
  gpus: number;
  time_limit_seconds: number;
}

export interface ResourceObservation {
  at: string;
  slug: string;
  phase: string;
  taskClass: ResourceClass;
  backend?: string;
  cluster?: string;
  jobRef?: string;
  requested: ResourcePoint;
  queueS?: number;
  runS?: number;
  peakRssGib?: number;
  /** CPU seconds it used, where its script said so. */
  cpuS?: number;
  cpuUtilPct?: number;
  gpuUtilPct?: number;
  exitCode?: number;
  outcome: ResourceOutcome;
  cacheHit?: boolean;
  note?: string;
}

export interface ParetoQuery {
  slug: string;
  taskClass: ResourceClass;
  backend?: string;
  clusters?: readonly string[];
  clusterLoad?: ReadonlyMap<string, ClusterStatus>;
  stickyCluster?: string;
  /** Items being worked on: each will want a job, also where none is there yet. */
  items?: number;
  defaults: { cpus: number; memoryGib: number; gpus: number; timeLimit: number };
}

export interface ParetoRecommendation {
  point: ResourcePoint;
  /** The memory that goes with one core of that machine. */
  gibPerCore: number;
  basis: "share" | "spare" | "scaling" | "oom_recovery" | "timeout_recovery" | "shed_unused_gpu";
  minMemoryGib?: number;
  reason: string;
}

const OOM_PATTERNS = /\b(?:out_of_memory|oom[-_\s]?kill(?:ed)?|out of memory|cannot allocate memory|std::bad_alloc|cuda error: out of memory|cuda out of memory)\b/i;
const TIMEOUT_PATTERNS = /\b(?:timed_out|timeout|time limit exceeded|due to time limit|deadline exceeded)\b/i;
const GPU_IDLE_PATTERNS = /\b(?:gpu_idle|watchdog[^.\n]*\bidle\b|0%\s+gpu|gpu utilization[^0-9\n]*0%)\b/i;

/** Total turnaround wall latency: queue wait + execution time (seconds). */
export const wallLatencyS = (obs: Pick<ResourceObservation, "queueS" | "runS">): number => Math.max(0, obs.queueS ?? 0) + Math.max(1, obs.runS ?? 1);

/** Classify raw phase/step/note into a normalized `ResourceClass`. */
export function inferTaskClass(value: string | undefined): ResourceClass {
  const text = (value ?? "").toLowerCase();
  if (text.includes("bench") || text.includes("opt")) return "bench";
  if (text.includes("port")) return "port";
  if (text.includes("verif") || text.includes("recheck")) return "verify";
  if (text.includes("test") || text.includes("check")) return "test";
  if (text.includes("build") || text.includes("impl") || text.includes("compil")) return "build";
  return "custom";
}

function parseDurationPair(submittedAt?: string, startedAt?: string, endedAt?: string): { queueS?: number; runS?: number } {
  const sub = submittedAt ? Date.parse(submittedAt) : Number.NaN;
  const start = startedAt ? Date.parse(startedAt) : Number.NaN;
  const end = endedAt ? Date.parse(endedAt) : Number.NaN;
  return {
    ...(Number.isFinite(sub) && Number.isFinite(start) && start >= sub && { queueS: Math.round((start - sub) / 1000) }),
    ...(Number.isFinite(start) && Number.isFinite(end) && end >= start && { runS: Math.max(1, Math.round((end - start) / 1000)) }),
  };
}

function parseMemoryFromText(text: string): number | undefined {
  // `/usr/bin/time -v`: Maximum resident set size (kbytes): 1234567
  const kbMatch = /maximum resident set size \(kbytes\):\s*(\d+)/i.exec(text);
  if (kbMatch?.[1]) return Number((Number(kbMatch[1]) / (1024 * 1024)).toFixed(2));
  // Slurm sacct: MaxRSS=12.4G / 4096M / 524288K
  const rssMatch = /\bmaxrss[=:\s]+(\d+(?:\.\d+)?)\s*([kmg])i?b?\b/i.exec(text);
  if (rssMatch?.[1] && rssMatch[2]) {
    const val = Number(rssMatch[1]);
    const unit = rssMatch[2].toLowerCase();
    if (unit === "k") return Number((val / (1024 * 1024)).toFixed(2));
    if (unit === "m") return Number((val / 1024).toFixed(2));
    return Number(val.toFixed(2));
  }
  return undefined;
}

/** What a job's script prints at its end (see `promptBlock`): its wall seconds, and the CPU seconds of its commands by bash's `times`. */
function parseUse(text: string): { wallS: number; cpuS: number } | undefined {
  const found = /SPUR_USE wall_s=(\d+)\s+\S+\s+\S+\s+(\d+)m([\d.]+)s\s+(\d+)m([\d.]+)s/.exec(text.replace(/\\n/g, "\n"));
  if (found === null) return undefined;
  const [wall, m1, s1, m2, s2] = found.slice(1).map(Number) as [number, number, number, number, number];
  return { wallS: Math.max(1, wall), cpuS: (m1 + m2) * 60 + s1 + s2 };
}

/**
 * How a kind of work scales, from jobs that said how busy their cores were: seconds that run on one core (`serial`) and core
 * seconds that divide (`parallel`), by Amdahl's law. A job of n cores that took T seconds and used B core seconds has
 * T = s + p / n and B = s + p. Jobs count by their work, so a build of everything outweighs one that compiled a single file.
 */
export function scalingOf(observations: readonly ResourceObservation[]): { serial: number; parallel: number } | undefined {
  let serial = 0;
  let parallel = 0;
  for (const { outcome, requested, runS, cpuS, cpuUtilPct } of observations) {
    // What failed was measured all the same; what was cut off was not.
    if (outcome === "oom" || outcome === "timeout" || requested.gpus > 0 || runS === undefined) continue;
    const used = Math.min(cpuS ?? ((cpuUtilPct ?? 0) / 100) * requested.cpus * runS, requested.cpus * runS);
    if (used <= 0) continue;
    // One core cannot tell the two apart: what kept it busy counts as work that divides, or one core would stay one core for ever.
    const p = requested.cpus < 2 ? used : Math.max(0, (used - runS) / (1 - 1 / requested.cpus));
    parallel += p;
    serial += Math.max(0, runS - p / requested.cpus);
  }
  return serial + parallel > 0 ? { serial, parallel } : undefined;
}

/**
 * The knee of time against core seconds, p / s cores: with more, the time saved is worth less than the cores spent on it, with fewer
 * the other way round (there time x core seconds is least). `most` is what the machine can spare now.
 */
export function kneeCpus({ serial, parallel }: { serial: number; parallel: number }, most: number): number {
  return Math.max(1, Math.min(serial > 0 ? Math.round(parallel / serial) : most, most));
}

function parseCpuUtilFromText(text: string): number | undefined {
  const timeMatch = /percent of cpu this job got:\s*(\d+(?:\.\d+)?)%/i.exec(text);
  if (timeMatch?.[1]) return Math.min(100, Math.round(Number(timeMatch[1])));
  const plainMatch = /\bcpu[_\s]?util(?:ization)?[=:\s]+(\d+(?:\.\d+)?)%/i.exec(text);
  if (plainMatch?.[1]) return Math.min(100, Math.round(Number(plainMatch[1])));
  return undefined;
}

function parseGpuUtilFromText(text: string): number | undefined {
  const matches = [...text.matchAll(/\bgpu[_\s]?(?:util(?:ization)?)?[=:\s]+(\d+(?:\.\d+)?)%/gi)];
  if (matches.length === 0) return undefined;
  const peak = Math.max(...matches.map((m) => Number(m[1])));
  return Number.isFinite(peak) ? Math.min(100, Math.round(peak)) : undefined;
}

/**
 * Parse one agent-reported `ResourceLogEntry` (including any pasted raw `molq`
 * status/logs or GNU time excerpt) into a normalized `ResourceObservation`.
 */
export function parseResourceLog(
  entry: ResourceLogEntry,
  context: { slug: string; phase: string; backend?: string; cluster?: string; defaults: ResourcePoint; at?: string },
): ResourceObservation {
  const raw = entry.raw_log_excerpt ?? "";
  let parsedJson: Record<string, unknown> | undefined;
  if (raw.trim().startsWith("{")) {
    try {
      parsedJson = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // Partial JSON or mixed text; fall back to regex parsing below.
    }
  }
  const snap = (Array.isArray(parsedJson?.snapshots) ? (parsedJson!.snapshots as Record<string, unknown>[])[0] : undefined) ?? (parsedJson?.result as Record<string, unknown> | undefined) ?? parsedJson;
  const times = snap ? parseDurationPair(snap.submitted_at as string | undefined, snap.started_at as string | undefined, snap.ended_at as string | undefined) : {};
  const exitCode = entry.exit_code ?? (typeof snap?.exit_code === "number" ? snap.exit_code : undefined);
  const failureReason = typeof snap?.failure_reason === "string" ? snap.failure_reason : undefined;
  const state = typeof snap?.state === "string" ? snap.state : undefined;

  const cpus = Math.max(1, Math.round(entry.cpus ?? context.defaults.cpus));
  const memory_gib = Math.max(1, Math.round(entry.memory_gib ?? context.defaults.memory_gib));
  const gpus = Math.max(0, Math.round(entry.gpus ?? context.defaults.gpus));
  const time_limit_seconds = Math.max(60, Math.round(entry.time_limit_seconds ?? context.defaults.time_limit_seconds));
  const queueS = entry.queue_s ?? times.queueS;
  const use = parseUse(raw);
  const runS = use?.wallS ?? entry.run_s ?? times.runS;
  const peakRssGib = entry.peak_rss_gib ?? parseMemoryFromText(raw);
  const cpuUtilPct = use !== undefined ? Math.min(100, Math.round((100 * use.cpuS) / (use.wallS * cpus))) : (entry.cpu_util_pct ?? parseCpuUtilFromText(raw));
  const gpuUtilPct = entry.gpu_util_pct ?? parseGpuUtilFromText(raw);

  let outcome: ResourceOutcome = entry.outcome ?? "ok";
  if (entry.outcome === undefined) {
    if (failureReason === "out_of_memory" || exitCode === 137 || OOM_PATTERNS.test(raw)) outcome = "oom";
    else if (failureReason === "timeout" || state === "timed_out" || exitCode === 124 || TIMEOUT_PATTERNS.test(raw)) outcome = "timeout";
    else if (gpus > 0 && ((gpuUtilPct !== undefined && gpuUtilPct < 5 && (runS ?? 60) >= 30) || GPU_IDLE_PATTERNS.test(raw))) outcome = "gpu_idle";
    else if (state === "failed" || (exitCode !== undefined && exitCode !== 0)) outcome = "failed";
    else if (queueS !== undefined && runS !== undefined && queueS > 60 && queueS > runS * 2) outcome = "overqueued";
  }

  return {
    at: context.at ?? new Date().toISOString(),
    slug: context.slug,
    phase: context.phase,
    taskClass: inferTaskClass(entry.task_class ?? context.phase),
    ...(entry.backend !== undefined || context.backend !== undefined ? { backend: entry.backend ?? context.backend } : {}),
    ...(entry.cluster !== undefined || context.cluster !== undefined ? { cluster: entry.cluster ?? context.cluster } : {}),
    ...(entry.job_ref !== undefined && { jobRef: entry.job_ref }),
    requested: {
      ...(entry.cluster !== undefined || context.cluster !== undefined ? { cluster: entry.cluster ?? context.cluster } : {}),
      cpus,
      memory_gib,
      gpus,
      time_limit_seconds,
    },
    ...(queueS !== undefined && { queueS }),
    ...(runS !== undefined && { runS }),
    ...(peakRssGib !== undefined && { peakRssGib }),
    ...(use !== undefined && { cpuS: Math.round(use.cpuS) }),
    ...(cpuUtilPct !== undefined && { cpuUtilPct }),
    ...(gpuUtilPct !== undefined && { gpuUtilPct }),
    ...(exitCode !== undefined && { exitCode }),
    outcome,
    ...(entry.cache_hit !== undefined && { cacheHit: entry.cache_hit }),
    ...(entry.note !== undefined && { note: entry.note }),
  };
}

/** The jobs that no other one beats in time, core seconds, memory and GPU seconds together. No weights: what a GPU is worth in cores is nobody's to say here. */
export function paretoFrontier(observations: readonly ResourceObservation[]): ResourceObservation[] {
  const costs = (o: ResourceObservation) => [wallLatencyS(o), ...[o.requested.cpus, o.requested.memory_gib, o.requested.gpus].map((n) => n * Math.max(1, o.runS ?? 1))];
  const feasible = observations.filter((obs) => obs.outcome === "ok" || obs.outcome === "overqueued").map((obs) => ({ obs, costs: costs(obs) }));
  const beats = (a: readonly number[], b: readonly number[]) => a.every((x, i) => x <= b[i]!) && a.some((x, i) => x < b[i]!);
  return feasible.filter((one) => !feasible.some((other) => beats(other.costs, one.costs))).map(({ obs }) => obs).sort((a, b) => wallLatencyS(a) - wallLatencyS(b));
}

export class ParetoAllocator {
  private readonly observations: ResourceObservation[] = [];

  constructor(
    seed: readonly ResourceObservation[] = [],
    private readonly options: {
      logPath?: string;
      onRecord?: (obs: ResourceObservation) => void;
    } = {},
  ) {
    if (options.logPath && existsSync(options.logPath)) {
      try {
        const lines = readFileSync(options.logPath, "utf8").split("\n").filter(Boolean);
        for (const line of lines.slice(-2000)) {
          try {
            const parsed = JSON.parse(line) as ResourceObservation;
            if (parsed?.requested && typeof parsed.slug === "string") this.observations.push(parsed);
          } catch {
            // Skip malformed trailing line.
          }
        }
      } catch {
        // Ignore unreadable disk log at boot.
      }
    }
    // A run that goes on brings what it wrote to the file as well: each job counts once.
    for (const obs of seed) if (!this.knows(obs)) this.observations.push(obs);
  }

  /** The same job, read at whatever time. */
  private knows(one: ResourceObservation): boolean {
    const said = (obs: ResourceObservation) => JSON.stringify({ ...obs, at: "" });
    return this.observations.some((obs) => obs.slug === one.slug && said(obs) === said(one));
  }

  all(): readonly ResourceObservation[] {
    return this.observations;
  }

  record(obs: ResourceObservation): void {
    this.observations.push(obs);
    this.options.onRecord?.(obs);
    if (this.options.logPath) {
      try {
        mkdirSync(dirname(this.options.logPath), { recursive: true });
        appendFileSync(this.options.logPath, `${JSON.stringify(obs)}\n`);
      } catch {
        // Non-fatal: journal already captured it.
      }
    }
  }

  ingestStep(
    slug: string,
    phase: string,
    entries: readonly ResourceLogEntry[] | undefined,
    defaults: ParetoQuery["defaults"],
    stickyCluster?: string,
  ): ResourceObservation[] {
    if (!entries || entries.length === 0) return [];
    const out: ResourceObservation[] = [];
    for (const entry of entries) {
      const obs = parseResourceLog(entry, {
        slug,
        phase,
        backend: entry.backend,
        cluster: entry.cluster ?? stickyCluster,
        defaults: { cpus: defaults.cpus, memory_gib: defaults.memoryGib, gpus: entry.backend === "cpu" ? 0 : defaults.gpus, time_limit_seconds: defaults.timeLimit },
      });
      // A step that was done before a restart gives its answer again.
      if (this.knows(obs)) continue;
      this.record(obs);
      out.push(obs);
    }
    return out;
  }

  /** What the whole project's jobs of this kind said, whichever item, step or run they were for. A build says nothing about what a timing needs. */
  private historyOf(taskClass: ResourceClass, backend?: string): ResourceObservation[] {
    return this.observations.filter((o) => o.taskClass === taskClass && (backend === undefined || o.backend === undefined || o.backend === backend));
  }

  /** The open cluster with the best observed wall latency, failure rate and room for a new item. An item stays where it is: its build is there, and its timings compare only on one machine. */
  pickBestCluster(
    slug: string,
    taskClass: ResourceClass,
    backend: string | undefined,
    clusters: readonly string[],
    load: ReadonlyMap<string, ClusterStatus>,
    assigned: Map<string, string>,
  ): string | undefined {
    if (clusters.length === 0) return undefined;
    if (clusters.length === 1) return clusters[0];
    const open = clusters.filter((c) => load.get(c)?.open !== false);
    const candidates = open.length > 0 ? open : clusters;
    const sticky = assigned.get(slug);
    if (sticky !== undefined && candidates.includes(sticky)) return sticky;
    const pressure = pressures(candidates, load, assigned);

    const seen = this.historyOf(taskClass, backend).filter((o) => o.cluster !== undefined && candidates.includes(o.cluster));
    const ended = seen.filter((o) => o.outcome !== "oom" && o.outcome !== "timeout" && o.outcome !== "failed" && o.runS !== undefined);
    if (ended.length === 0) return pickCluster(slug, candidates, load, assigned);
    // How long a job is likely to take there: what the ones that ended took, by how often one ends, and longer where more is on the machine.
    const mean = (list: readonly ResourceObservation[]) => list.reduce((sum, o) => sum + wallLatencyS(o), 0) / list.length;
    const score = (c: string) => {
      const good = ended.filter((o) => o.cluster === c);
      return mean(good.length > 0 ? good : ended) * ((seen.filter((o) => o.cluster === c).length + 1) / (good.length + 1)) * (1 + pressure.get(c)!);
    };
    const scores = new Map(candidates.map((c) => [c, score(c)]));
    const best = [...candidates].sort((a, b) => scores.get(a)! - scores.get(b)!)[0]!;
    assigned.set(slug, best);
    return best;
  }

  /**
   * What the next job asks for. Nothing here is a number of ours: the first job of a kind gets its share of the machine as it is
   * filled now, every later one the size that follows from the logs of the project's jobs before it, round after round. Memory is its
   * share of the machine too, however few cores pay, and never below a peak that was seen.
   */
  recommend(query: ParetoQuery): ParetoRecommendation {
    const { slug, taskClass, backend, clusters = [], clusterLoad = new Map<string, ClusterStatus>(), stickyCluster, items = 0, defaults } = query;
    const assigned = new Map<string, string>(stickyCluster ? [[slug, stickyCluster]] : []);
    const cluster = clusters.length > 0 ? this.pickBestCluster(slug, taskClass, backend, clusters, clusterLoad, assigned) : stickyCluster;
    const live = cluster === undefined ? undefined : clusterLoad.get(cluster);
    // Where molq does not know how big the machine is, the caller's own request is the measure.
    const machine = { cpus: live?.cpus ?? defaults.cpus, memoryGib: live?.memoryGib ?? defaults.memoryGib };
    const share = live?.cpus === undefined ? defaults.cpus : Math.max(1, Math.floor(live.cpus / Math.max(live.running + live.queued + 1, items)));

    const history = this.historyOf(taskClass, backend);
    const latest = history.at(-1);
    const scaling = scalingOf(history);
    // A core that nobody waits for costs nothing: a job takes its whole share, which is the fastest. Where jobs wait, each takes only what pays.
    const waiting = live === undefined || live.queued > 0;
    const cpus = scaling === undefined || !waiting ? share : kneeCpus(scaling, share);
    const peaks = history.map((o) => o.peakRssGib).filter((x): x is number => x !== undefined);
    // Where memory ran out, half of what is left up to the whole machine is added; the next job says whether that was enough.
    const short = history.filter((o) => o.outcome === "oom").map((o) => Math.ceil((o.requested.memory_gib + Math.max(machine.memoryGib, o.requested.memory_gib)) / 2));
    const minMemoryGib = peaks.length + short.length > 0 ? Math.ceil(Math.max(...peaks, ...short)) : undefined;
    const late = history.filter((o) => o.outcome === "timeout").map((o) => o.requested.time_limit_seconds + defaults.timeLimit);
    const idle = latest?.outcome === "gpu_idle" && taskClass !== "port" && taskClass !== "bench";
    const gpus = taskClass === "build" || backend === "cpu" || idle ? 0 : defaults.gpus;
    const basis = latest?.outcome === "oom" ? "oom_recovery" : latest?.outcome === "timeout" ? "timeout_recovery" : idle ? "shed_unused_gpu" : scaling === undefined ? "share" : waiting ? "scaling" : "spare";
    const reasons = {
      oom_recovery: `memory ran out at ${latest?.requested.memory_gib} GiB`,
      timeout_recovery: `the last job did not end within ${latest?.requested.time_limit_seconds} s`,
      shed_unused_gpu: `the GPU of the last job was idle (${latest?.gpuUtilPct ?? 0}%)`,
      scaling: scaling && `from the logs of ${history.length} job(s) of this project: ${Math.round(scaling.serial)} s run on one core, ${Math.round(scaling.parallel)} core s divide; jobs are waiting, so what pays: ${kneeCpus(scaling, Number.MAX_SAFE_INTEGER)}, at most the share of ${share}`,
      spare: scaling && `no job is waiting for cores: the whole share; ${kneeCpus(scaling, Number.MAX_SAFE_INTEGER)} would pay if there were, from the logs of ${history.length} job(s) of this project`,
      share: "nothing measured yet: its share of the machine as it is filled now",
    };
    return {
      point: {
        ...(cluster !== undefined && { cluster }),
        cpus,
        memory_gib: Math.min(machine.memoryGib, Math.max(1, Math.floor((machine.memoryGib * share) / machine.cpus), minMemoryGib ?? 1)),
        gpus,
        time_limit_seconds: Math.max(defaults.timeLimit, ...late),
      },
      gibPerCore: Math.ceil(machine.memoryGib / machine.cpus),
      basis,
      ...(minMemoryGib !== undefined && { minMemoryGib }),
      reason: reasons[basis]!,
    };
  }

  /** Format compact directive injected into agent prompts so agents follow Spur's Pareto choice & report job logs. */
  promptBlock(query: ParetoQuery): string {
    // Verify and Optimize time while their builds and tests run: a whole empty machine asked for those would wait until the timing ends.
    const beside = { ...query, items: Math.max(query.items ?? 0, 1) + 1 };
    const rec = this.recommend(query.taskClass === "verify" ? beside : query);
    const { point, basis, minMemoryGib, gibPerCore, reason } = rec;
    const cpus = query.taskClass === "bench" ? "<the threads the project sets for the benchmark>" : point.cpus;
    // Few cores with a whole share of the memory, held for as long as a timing runs, keep others waiting while the cores are idle.
    const ofThreads = `${gibPerCore} for each of its threads${minMemoryGib === undefined ? "" : `, at least ${minMemoryGib}`}`;
    const memory = query.taskClass === "bench" ? `<${ofThreads}>` : point.memory_gib;
    const spec = `${point.cluster ? `cluster=${point.cluster}, ` : ""}cpus=${cpus}, memory_gib=${memory}, gpus=${point.gpus}, time_limit_seconds=${point.time_limit_seconds}`;
    // The step that times also builds and tests: with the threads of the timing alone it would do that on one core.
    const build = query.taskClass === "bench" ? this.recommend({ ...beside, taskClass: "build" }).point : undefined;
    return (
      `SPUR RESOURCE BRAIN (molq submits; Spur decides): for ${query.taskClass}${query.backend ? `/${query.backend}` : ""}, use [${spec}] (${basis}: ${reason}${minMemoryGib !== undefined ? `; min_mem=${minMemoryGib}GiB` : ""}). ` +
      `These numbers are for the main job of this step; a program that sets its own threads gets as many cores as it uses, and a timing exactly the threads that the project sets for that benchmark (its suite, options or profile), the same for both programs. Every job with fewer cores than these, a timing too, asks for memory_gib = ${ofThreads}: what it holds and does not use keeps the others waiting. ` +
      `${build ? `Builds and tests of this step are jobs of their own, never part of a timing: use cpus=${build.cpus}, memory_gib=${build.memory_gib} for them. ` : ""}` +
      `Begin each job's script with this line, and put the three lines it prints at the end of stdout into raw_log_excerpt with the cpus asked for: trap 'echo "SPUR_USE wall_s=$SECONDS"; times' EXIT. ` +
      `After each molq job, read \`molq job status --ref '<ref>'\` and \`molq job logs --ref '<ref>' --stream stderr${point.gpus > 0 ? " (and --stream gpu / --stream watchdog)" : ""}\` and report timing/RSS/utilization or \`raw_log_excerpt\` in \`resource_logs\` so Spur updates the Pareto frontier. `
    );
  }

  /** Compact aggregate summary for Retro and end-of-run diagnostics. */
  summary(): string {
    if (this.observations.length === 0) return "";
    const ooms = this.observations.filter((o) => o.outcome === "oom").length;
    const timeouts = this.observations.filter((o) => o.outcome === "timeout").length;
    const gpuIdle = this.observations.filter((o) => o.outcome === "gpu_idle").length;
    const overqueued = this.observations.filter((o) => o.outcome === "overqueued").length;
    const groups = new Map<string, ResourceObservation[]>();
    for (const obs of this.observations) {
      const key = `${obs.taskClass}/${obs.backend ?? "any"}`;
      const list = groups.get(key) ?? [];
      list.push(obs);
      groups.set(key, list);
    }
    const fronts = [...groups.entries()].map(([key, list]) => {
      const front = paretoFrontier(list);
      const sample = front[0];
      return sample ? `${key}: ${front.length} frontier (${sample.requested.cpus}c/${sample.requested.memory_gib}G/${sample.requested.gpus}g @ ${wallLatencyS(sample)}s)` : `${key}: 0 feasible`;
    });
    return `Pareto resource telemetry (${this.observations.length} jobs: ${ooms} OOM, ${timeouts} timeout, ${gpuIdle} GPU-idle, ${overqueued} overqueued): ${fronts.join("; ")}`;
  }
}
