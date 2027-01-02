/**
 * How large the next compute job should be. molq only submits jobs; spur reads
 * the logs of the ordinary ones, the whole project's, and learns from them what
 * each kind of work really used. Nothing here is a number of ours.
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { readLines } from "../load.js";
import { sum } from "../stats.js";
import { type ClusterStatus, pickCluster, pressures } from "./throttle.js";
import type { ResourceLogEntry } from "./types.js";

export type ResourceClass = "build" | "test" | "bench" | "verify" | "port" | "custom";
type Outcome = "ok" | "oom" | "timeout" | "gpu_idle" | "overqueued" | "failed";

export interface ResourcePoint {
  cluster?: string;
  cpus: number;
  memory_gib: number;
  gpus: number;
  time_limit_seconds: number;
}

/** One job, as the journal and the project's file keep it. */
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
  outcome: Outcome;
}

/** What a job asks for where molq does not know how big the machine is. */
interface Usual {
  cpus: number;
  memoryGib: number;
  gpus: number;
  timeLimit: number;
}

export interface ParetoQuery {
  slug: string;
  taskClass: ResourceClass;
  backend?: string;
  clusters: readonly string[];
  clusterLoad: ReadonlyMap<string, ClusterStatus>;
  stickyCluster?: string;
  /** Items being worked on: each will want a job, also where none is there yet. */
  items: number;
  defaults: Usual;
}

const OUT_OF_MEMORY = /\b(?:out_of_memory|oom[-_\s]?kill(?:ed)?|out of memory|cannot allocate memory|std::bad_alloc)\b|"exit_code"\s*:\s*137\b/i;
const TIMED_OUT = /\b(?:timed_out|timeout|time limit exceeded|due to time limit|deadline exceeded)\b|"exit_code"\s*:\s*124\b/i;
const GPU_IDLE = /\b(?:gpu_idle|watchdog[^.\n]*\bidle\b|0%\s+gpu|gpu utilization[^0-9\n]*0%)\b/i;
const FAILED = /"state"\s*:\s*"failed"|"exit_code"\s*:\s*-?[1-9]/;

/** Turnaround of a job: its wait for a machine and its run, in seconds. */
const wallLatencyS = ({ queueS = 0, runS = 1 }: ResourceObservation): number => queueS + Math.max(1, runS);

/** Reads what an agent says of a job, and the log it pasted: the lines its script printed at the end (see `promptBlock`), a status of molq, GNU time or sacct. */
export function parseResourceLog(entry: ResourceLogEntry, { slug, phase, cluster, defaults }: { slug: string; phase: string; cluster?: string; defaults: Usual }): ResourceObservation {
  const raw = (entry.raw_log_excerpt ?? "").replace(/\\n/g, "\n");
  const said = (pattern: RegExp) => pattern.exec(raw)?.slice(1);
  /** Seconds between two times of a molq status. */
  const between = (from: string, to: string) => {
    const [start, end] = [from, to].map((key) => Date.parse(said(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`))?.[0] ?? ""));
    return end! >= start! ? Math.round((end! - start!) / 1000) : undefined;
  };
  const percent = (value: number) => Math.min(100, Math.round(value));
  const least = (value: number, floor: number) => Math.max(floor, Math.round(value));

  const cpus = least(entry.cpus ?? defaults.cpus, 1);
  const gpus = entry.gpus ?? (entry.backend === "cpu" ? 0 : defaults.gpus);
  // Its wall seconds, and by bash's `times` the CPU seconds of its commands.
  const use = said(/SPUR_USE wall_s=(\d+)\s+\S+\s+\S+\s+(\d+)m([\d.]+)s\s+(\d+)m([\d.]+)s/)?.map(Number);
  const wallS = use && Math.max(1, use[0]!);
  const cpuS = use && (use[1]! + use[3]!) * 60 + use[2]! + use[4]!;
  const queueS = entry.queue_s ?? between("submitted_at", "started_at");
  const runS = wallS ?? entry.run_s ?? between("started_at", "ended_at");
  const rss = said(/(?:maximum resident set size \(kbytes\)|\bmaxrss)[=:\s]+(\d+(?:\.\d+)?)\s*(?:([kmg])i?b?\b)?/i);
  const busy = said(/(?:percent of cpu this job got|\bcpu[_\s]?util(?:ization)?)[=:\s]+(\d+(?:\.\d+)?)%/i);
  const gpuBusy = [...raw.matchAll(/\bgpu[_\s]?(?:util(?:ization)?)?[=:\s]+(\d+(?:\.\d+)?)%/gi)].map((found) => Number(found[1]));
  const gpuUtilPct = gpuBusy.length > 0 ? percent(Math.max(...gpuBusy)) : undefined;

  const outcomeOf = (): Outcome => {
    if (OUT_OF_MEMORY.test(raw)) return "oom";
    if (TIMED_OUT.test(raw)) return "timeout";
    if (gpus > 0 && ((gpuUtilPct !== undefined && gpuUtilPct < 5 && (runS ?? 60) >= 30) || GPU_IDLE.test(raw))) return "gpu_idle";
    if (FAILED.test(raw)) return "failed";
    return queueS !== undefined && runS !== undefined && queueS > 60 && queueS > runS * 2 ? "overqueued" : "ok";
  };
  // The order of the names is that of the lines written before: a job told again is known by them.
  return {
    at: new Date().toISOString(),
    slug,
    phase,
    taskClass: entry.task_class ?? (phase === "Implement" ? "build" : "custom"),
    backend: entry.backend,
    cluster: entry.cluster ?? cluster,
    jobRef: entry.job_ref,
    requested: { cluster: entry.cluster ?? cluster, cpus, memory_gib: least(entry.memory_gib ?? defaults.memoryGib, 1), gpus, time_limit_seconds: least(entry.time_limit_seconds ?? defaults.timeLimit, 60) },
    queueS,
    runS,
    peakRssGib: entry.peak_rss_gib ?? (rss && Number((Number(rss[0]) / { k: 1024 ** 2, m: 1024, g: 1 }[(rss[1] ?? "k").toLowerCase()]!).toFixed(2))),
    cpuS: cpuS && Math.round(cpuS),
    cpuUtilPct: cpuS === undefined ? busy && percent(Number(busy[0])) : percent((100 * cpuS) / (wallS! * cpus)),
    gpuUtilPct,
    outcome: entry.outcome ?? outcomeOf(),
  };
}

/**
 * How a kind of work scales, from jobs that said how busy their cores were: seconds that run on one core (`serial`) and core
 * seconds that divide (`parallel`), by Amdahl's law. A job of n cores that took T seconds and used B core seconds has
 * T = s + p / n and B = s + p. Jobs count by their work, so a build of everything outweighs one that compiled a single file.
 */
function scalingOf(observations: readonly ResourceObservation[]): { serial: number; parallel: number } | undefined {
  let [serial, parallel] = [0, 0];
  for (const { outcome, requested: { cpus, gpus }, runS, cpuS, cpuUtilPct = 0 } of observations) {
    // What failed was measured all the same; what was cut off was not.
    if (outcome === "oom" || outcome === "timeout" || gpus > 0 || runS === undefined) continue;
    const used = Math.min(cpuS ?? (cpuUtilPct / 100) * cpus * runS, cpus * runS);
    if (used <= 0) continue;
    // One core cannot tell the two apart: what kept it busy counts as work that divides, or one core would stay one core for ever.
    const divides = cpus < 2 ? used : Math.max(0, (used - runS) / (1 - 1 / cpus));
    parallel += divides;
    serial += Math.max(0, runS - divides / cpus);
  }
  return serial + parallel > 0 ? { serial, parallel } : undefined;
}

/** The jobs that no other one beats in time, core seconds, memory and GPU seconds together. No weights: what a GPU is worth in cores is nobody's to say here. */
export function paretoFrontier(observations: readonly ResourceObservation[]): ResourceObservation[] {
  const feasible = observations
    .filter(({ outcome }) => outcome === "ok" || outcome === "overqueued")
    .map((job) => ({ job, costs: [wallLatencyS(job), ...[job.requested.cpus, job.requested.memory_gib, job.requested.gpus].map((n) => n * Math.max(1, job.runS ?? 1))] }));
  const beats = (a: readonly number[], b: readonly number[]) => a.every((x, i) => x <= b[i]!) && a.some((x, i) => x < b[i]!);
  return feasible.filter((one) => !feasible.some((other) => beats(other.costs, one.costs))).map(({ job }) => job).sort((a, b) => wallLatencyS(a) - wallLatencyS(b));
}

/** Jobs of the project's file that still count. */
const KEPT = 2000;

export class ParetoAllocator {
  /** By all that was said of a job but when: one told again, by the journal, the file or a step done before a restart, counts once. */
  private readonly jobs = new Map<string, ResourceObservation>();

  constructor(
    seed: readonly ResourceObservation[] = [],
    private readonly options: { logPath?: string; onRecord?: (job: ResourceObservation) => void } = {},
  ) {
    const { logPath } = options;
    for (const job of [...(logPath !== undefined && existsSync(logPath) ? readLines<ResourceObservation>(logPath).slice(-KEPT) : []), ...seed]) this.add(job);
  }

  private add(job: ResourceObservation): boolean {
    const key = JSON.stringify({ ...job, at: "" });
    if (this.jobs.has(key)) return false;
    this.jobs.set(key, job);
    return true;
  }

  all(): readonly ResourceObservation[] {
    return [...this.jobs.values()];
  }

  /** Keeps a job; false when it is known already. */
  record(job: ResourceObservation): boolean {
    if (!this.add(job)) return false;
    this.options.onRecord?.(job);
    const { logPath } = this.options;
    if (logPath !== undefined) {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, `${JSON.stringify(job)}\n`);
    }
    return true;
  }

  /** Keeps the jobs a step reported; returns the new ones. */
  ingestStep(slug: string, phase: string, entries: readonly ResourceLogEntry[] | undefined, defaults: Usual, cluster?: string): ResourceObservation[] {
    return (entries ?? []).map((entry) => parseResourceLog(entry, { slug, phase, cluster, defaults })).filter((job) => this.record(job));
  }

  /** What the whole project's jobs of this kind said, whichever item, step or run they were for. A build says nothing about what a timing needs. */
  private historyOf(taskClass: ResourceClass, backend?: string): ResourceObservation[] {
    return this.all().filter((job) => job.taskClass === taskClass && (backend === undefined || job.backend === undefined || job.backend === backend));
  }

  /** The open cluster with the best observed wall latency, failure rate and room for a new item. An item stays where it is: its build is there, and its timings compare only on one machine. */
  pickBestCluster(slug: string, taskClass: ResourceClass, backend: string | undefined, clusters: readonly string[], load: ReadonlyMap<string, ClusterStatus>, assigned: Map<string, string>): string | undefined {
    if (clusters.length < 2) return clusters[0];
    const open = clusters.filter((name) => load.get(name)?.open !== false);
    const candidates = open.length > 0 ? open : clusters;
    const sticky = assigned.get(slug);
    if (sticky !== undefined && candidates.includes(sticky)) return sticky;

    const seen = Map.groupBy(this.historyOf(taskClass, backend).filter(({ cluster }) => candidates.includes(cluster!)), ({ cluster }) => cluster!);
    const endedOn = (name: string) => (seen.get(name) ?? []).filter(({ outcome, runS }) => !["oom", "timeout", "failed"].includes(outcome) && runS !== undefined);
    const ended = candidates.flatMap(endedOn);
    if (ended.length === 0) return pickCluster(slug, candidates, load, assigned);
    const pressure = pressures(candidates, load, assigned);
    // How long a job is likely to take there: what the ones that ended took, by how often one ends, and longer where more is on the machine.
    const score = (name: string) => {
      const good = endedOn(name);
      const took = good.length > 0 ? good : ended;
      return (sum(took, wallLatencyS) / took.length) * (((seen.get(name)?.length ?? 0) + 1) / (good.length + 1)) * (1 + pressure.get(name)!);
    };
    const best = candidates.toSorted((a, b) => score(a) - score(b))[0]!;
    assigned.set(slug, best);
    return best;
  }

  /**
   * What the next job asks for: the first job of a kind gets its share of the machine as it is filled now, every later one the size
   * that follows from the logs of the project's jobs before it, round after round. Memory goes with the cores it asks for, so that
   * jobs fill a machine's cores before they use up its memory on paper, and is never below a peak that was seen.
   */
  recommend({ slug, taskClass, backend, clusters, clusterLoad, stickyCluster, items, defaults }: ParetoQuery) {
    const assigned = new Map(stickyCluster === undefined ? [] : [[slug, stickyCluster]]);
    const cluster = clusters.length > 0 ? this.pickBestCluster(slug, taskClass, backend, clusters, clusterLoad, assigned) : stickyCluster;
    const live = clusterLoad.get(cluster!);
    const machine = { cpus: live?.cpus ?? defaults.cpus, memoryGib: live?.memoryGib ?? defaults.memoryGib };
    const share = live?.cpus === undefined ? defaults.cpus : Math.max(1, Math.floor(live.cpus / Math.max(live.running + live.queued + 1, items)));

    const history = this.historyOf(taskClass, backend);
    const latest = history.at(-1);
    const scaling = scalingOf(history);
    // The knee of time against core seconds: with more cores the time saved is worth less than the cores spent on it, with fewer the other way round.
    const pays = scaling && Math.max(1, scaling.serial > 0 ? Math.round(scaling.parallel / scaling.serial) : Number.MAX_SAFE_INTEGER);
    // A core that nobody waits for costs nothing: a job takes its whole share, which is the fastest. Where jobs wait, each takes only what pays.
    const waiting = live === undefined || live.queued > 0;
    // Where memory ran out, half of what is left up to the whole machine is added; the next job says whether that was enough.
    const needed = history.flatMap(({ outcome, peakRssGib = 0, requested }) => [peakRssGib, outcome === "oom" ? (requested.memory_gib + Math.max(machine.memoryGib, requested.memory_gib)) / 2 : 0]);
    const minMemoryGib = Math.ceil(Math.max(0, ...needed)) || undefined;
    const late = history.filter(({ outcome }) => outcome === "timeout").map(({ requested }) => requested.time_limit_seconds + defaults.timeLimit);
    const idle = latest?.outcome === "gpu_idle" && taskClass !== "port" && taskClass !== "bench";
    const [basis, reason]: [string, string] =
      latest?.outcome === "oom" ? ["oom_recovery", `memory ran out at ${latest.requested.memory_gib} GiB`]
      : latest?.outcome === "timeout" ? ["timeout_recovery", `the last job did not end within ${latest.requested.time_limit_seconds} s`]
      : idle ? ["shed_unused_gpu", `the GPU of the last job was idle (${latest.gpuUtilPct ?? 0}%)`]
      : scaling === undefined ? ["share", "nothing measured yet: its share of the machine as it is filled now"]
      : waiting ? ["scaling", `from the logs of ${history.length} job(s) of this project: ${Math.round(scaling.serial)} s run on one core, ${Math.round(scaling.parallel)} core s divide; jobs are waiting, so what pays: ${pays}, at most the share of ${share}`]
      : ["spare", `no job is waiting for cores: the whole share; ${pays} would pay if there were, from the logs of ${history.length} job(s) of this project`];
    const cpus = pays === undefined || !waiting ? share : Math.min(pays, share);
    const point: ResourcePoint = {
      cluster,
      cpus,
      memory_gib: Math.min(machine.memoryGib, Math.max(1, Math.floor((machine.memoryGib * cpus) / machine.cpus), minMemoryGib ?? 1)),
      gpus: taskClass === "build" || backend === "cpu" || idle ? 0 : defaults.gpus,
      time_limit_seconds: Math.max(defaults.timeLimit, ...late),
    };
    /** `gibPerCore`: the memory that goes with one core of that machine. */
    return { point, gibPerCore: Math.ceil(machine.memoryGib / machine.cpus), basis, minMemoryGib, reason };
  }

  /** What an agent is told of the jobs of its step: their size, and how to report them. */
  promptBlock(query: ParetoQuery): string {
    const { taskClass, backend } = query;
    const timing = taskClass === "bench";
    // A reviewer times while their builds and tests run: a whole empty machine asked for those would wait until the timing ends.
    const beside = { ...query, items: Math.max(query.items, 1) + 1 };
    const { point, basis, minMemoryGib, gibPerCore, reason } = this.recommend(taskClass === "verify" ? beside : query);
    // Few cores with a whole share of the memory, held for as long as a timing runs, keep others waiting while the cores are idle.
    const ofThreads = `${gibPerCore} for each of its threads${minMemoryGib === undefined ? "" : `, at least ${minMemoryGib}`}`;
    const [cpus, memory] = timing ? ["<the threads the project sets for the benchmark>", `<${ofThreads}>`] : [point.cpus, point.memory_gib];
    // The step that times also builds and tests: with the threads of the timing alone it would do that on one core.
    const build = timing && this.recommend({ ...beside, taskClass: "build" }).point;
    return (
      `SPUR RESOURCE BRAIN for ${taskClass}${backend ? `/${backend}` : ""}: [${point.cluster ? `cluster=${point.cluster}, ` : ""}cpus=${cpus}, memory_gib=${memory}, gpus=${point.gpus}, time_limit_seconds=${point.time_limit_seconds}] (${basis}: ${reason}${minMemoryGib === undefined ? "" : `; min_mem=${minMemoryGib}GiB`}). ` +
      `That is the main job of this step. A program that sets its own threads gets as many cores as it uses, a timing exactly the threads the project sets for that benchmark, the same for both programs. A job with fewer cores asks for memory_gib = ${ofThreads}. ` +
      `${build ? `Builds and tests are jobs of their own beside a timing: cpus=${build.cpus}, memory_gib=${build.memory_gib}. ` : ""}` +
      `Begin each script with trap 'echo "SPUR_USE wall_s=$SECONDS"; times' EXIT, and report each job in resource_logs, with the three lines that prints${point.gpus > 0 ? " and the gpu stream's use" : ""} in raw_log_excerpt. `
    );
  }

  /** All jobs in one line, for the chief. */
  summary(): string {
    const jobs = this.all();
    if (jobs.length === 0) return "";
    const count = (outcome: Outcome) => jobs.filter((job) => job.outcome === outcome).length;
    const fronts = [...Map.groupBy(jobs, ({ taskClass, backend }) => `${taskClass}/${backend ?? "any"}`)].map(([kind, own]) => {
      const front = paretoFrontier(own);
      const [best] = front;
      return best ? `${kind}: ${front.length} frontier (${best.requested.cpus}c/${best.requested.memory_gib}G/${best.requested.gpus}g @ ${wallLatencyS(best)}s)` : `${kind}: 0 feasible`;
    });
    return `Pareto resource telemetry (${jobs.length} jobs: ${count("oom")} OOM, ${count("timeout")} timeout, ${count("gpu_idle")} GPU-idle, ${count("overqueued")} overqueued): ${fronts.join("; ")}`;
  }
}
