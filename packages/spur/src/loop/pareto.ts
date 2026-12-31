/**
 * Spur's resource brain: `molq` only submits jobs and captures raw streams,
 * while Spur parses job & build logs to learn the Pareto frontier of
 * `(wall_latency = queue + run, compute_cost)` per task class & backend.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { pickCluster, type ClusterStatus } from "./throttle.js";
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
  cpuUtilPct?: number;
  gpuUtilPct?: number;
  exitCode?: number;
  outcome: ResourceOutcome;
  cacheHit?: boolean;
  note?: string;
}

export interface ClusterCapacity {
  cpus?: number;
  memory_gib?: number;
  gpus?: number;
  time_limit_seconds?: number;
}

export interface ParetoQuery {
  slug: string;
  taskClass: ResourceClass;
  backend?: string;
  clusters?: readonly string[];
  clusterLoad?: ReadonlyMap<string, ClusterStatus>;
  stickyCluster?: string;
  defaults: { cpus: number; memoryGib: number; gpus: number; timeLimit: number };
}

export interface ParetoRecommendation {
  point: ResourcePoint;
  basis: "baseline" | "pareto_knee" | "oom_recovery" | "timeout_recovery" | "downsize_probe" | "shed_unused_gpu" | "decongest";
  minMemoryGib?: number;
  minTimeLimitS?: number;
  frontierSize: number;
  reason: string;
}

const GPU_COST_WEIGHT = 16;
const MEM_COST_WEIGHT = 0.25;
const OOM_PATTERNS = /\b(?:out_of_memory|oom[-_\s]?kill(?:ed)?|out of memory|cannot allocate memory|std::bad_alloc|cuda error: out of memory|cuda out of memory)\b/i;
const TIMEOUT_PATTERNS = /\b(?:timed_out|timeout|time limit exceeded|due to time limit|deadline exceeded)\b/i;
const GPU_IDLE_PATTERNS = /\b(?:gpu_idle|watchdog[^.\n]*\bidle\b|0%\s+gpu|gpu utilization[^0-9\n]*0%)\b/i;

/** Total turnaround wall latency: queue wait + execution time (seconds). */
export const wallLatencyS = (obs: Pick<ResourceObservation, "queueS" | "runS">): number => Math.max(0, obs.queueS ?? 0) + Math.max(1, obs.runS ?? 1);

/** Weighted compute footprint across a job's execution duration. */
export const computeCost = (obs: Pick<ResourceObservation, "requested" | "runS">): number => {
  const { cpus, gpus, memory_gib } = obs.requested;
  return (cpus + gpus * GPU_COST_WEIGHT + memory_gib * MEM_COST_WEIGHT) * Math.max(1, obs.runS ?? 1);
};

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
  const runS = entry.run_s ?? times.runS;
  const peakRssGib = entry.peak_rss_gib ?? parseMemoryFromText(raw);
  const cpuUtilPct = entry.cpu_util_pct ?? parseCpuUtilFromText(raw);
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
    ...(cpuUtilPct !== undefined && { cpuUtilPct }),
    ...(gpuUtilPct !== undefined && { gpuUtilPct }),
    ...(exitCode !== undefined && { exitCode }),
    outcome,
    ...(entry.cache_hit !== undefined && { cacheHit: entry.cache_hit }),
    ...(entry.note !== undefined && { note: entry.note }),
  };
}

/**
 * Compute non-dominated feasible (`outcome === "ok"` or `"overqueued"`) observations
 * minimizing `(wallLatencyS, computeCost)`.
 */
export function paretoFrontier(observations: readonly ResourceObservation[]): ResourceObservation[] {
  const feasible = observations.filter((obs) => obs.outcome === "ok" || obs.outcome === "overqueued");
  if (feasible.length <= 1) return [...feasible];
  const ordered = [...feasible].sort((a, b) => wallLatencyS(a) - wallLatencyS(b) || computeCost(a) - computeCost(b));
  const frontier: ResourceObservation[] = [];
  let bestCost = Number.POSITIVE_INFINITY;
  for (const obs of ordered) {
    const cost = computeCost(obs);
    if (cost < bestCost) {
      frontier.push(obs);
      bestCost = cost;
    }
  }
  return frontier;
}

/** Task-class-aware starting shape before any logs exist (never blindly 16c/64G/1GPU everywhere). */
export function baselineFor(taskClass: ResourceClass, backend: string | undefined, defaults: ParetoQuery["defaults"]): ResourcePoint {
  const needsGpu = backend !== undefined && backend !== "cpu" && defaults.gpus > 0;
  switch (taskClass) {
    case "build":
      return {
        cpus: Math.min(defaults.cpus, 8),
        memory_gib: Math.min(defaults.memoryGib, 24),
        gpus: 0,
        time_limit_seconds: Math.min(defaults.timeLimit, 1800),
      };
    case "test":
      return {
        cpus: Math.min(defaults.cpus, 4),
        memory_gib: Math.min(defaults.memoryGib, 16),
        gpus: needsGpu ? defaults.gpus : 0,
        time_limit_seconds: Math.min(defaults.timeLimit, 1200),
      };
    case "port":
    case "bench":
    case "verify":
      return {
        cpus: defaults.cpus,
        memory_gib: defaults.memoryGib,
        gpus: backend === "cpu" ? 0 : defaults.gpus,
        time_limit_seconds: defaults.timeLimit,
      };
    default:
      return {
        cpus: Math.min(defaults.cpus, 8),
        memory_gib: Math.min(defaults.memoryGib, 32),
        gpus: needsGpu ? defaults.gpus : 0,
        time_limit_seconds: defaults.timeLimit,
      };
  }
}

export class ParetoAllocator {
  private readonly observations: ResourceObservation[] = [];
  private readonly capacities = new Map<string, ClusterCapacity>();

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
    for (const obs of seed) this.observations.push(obs);
  }

  /** Register discovered hardware capacity ceiling for a cluster so bumps never exceed cluster limits. */
  setCapacity(cluster: string, cap: ClusterCapacity): void {
    this.capacities.set(cluster, cap);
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
      const base = baselineFor(inferTaskClass(entry.task_class ?? phase), entry.backend, defaults);
      const obs = parseResourceLog(entry, {
        slug,
        phase,
        backend: entry.backend,
        cluster: entry.cluster ?? stickyCluster,
        defaults: { ...base, time_limit_seconds: base.time_limit_seconds },
      });
      this.record(obs);
      out.push(obs);
    }
    return out;
  }

  private clampToCluster(point: ResourcePoint, cluster: string | undefined): ResourcePoint {
    if (!cluster) return point;
    const cap = this.capacities.get(cluster);
    if (!cap) return point;
    return {
      ...point,
      cluster,
      cpus: cap.cpus !== undefined ? Math.min(point.cpus, cap.cpus) : point.cpus,
      memory_gib: cap.memory_gib !== undefined ? Math.min(point.memory_gib, cap.memory_gib) : point.memory_gib,
      gpus: cap.gpus !== undefined ? Math.min(point.gpus, cap.gpus) : point.gpus,
      time_limit_seconds: cap.time_limit_seconds !== undefined ? Math.min(point.time_limit_seconds, cap.time_limit_seconds) : point.time_limit_seconds,
    };
  }

  private scopedHistory(slug: string, taskClass: ResourceClass, backend?: string): ResourceObservation[] {
    const exact = this.observations.filter((o) => o.slug === slug && o.taskClass === taskClass && (backend === undefined || o.backend === backend));
    if (exact.length > 0) return exact;
    const byBackend = this.observations.filter((o) => o.taskClass === taskClass && (backend === undefined || o.backend === backend));
    if (byBackend.length > 0) return byBackend;
    const byClass = this.observations.filter((o) => o.taskClass === taskClass);
    return byClass.length > 0 ? byClass : [...this.observations];
  }

  /** Pick the best open cluster using observed Pareto wall latency, failure rate, queue pressure, and build-cache stickiness. */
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
    const relevant = this.scopedHistory(slug, taskClass, backend);
    const sticky = assigned.get(slug);

    // If no cluster performance observations exist yet, preserve baseline live-load + sticky behavior.
    const observedClusters = new Set(relevant.map((r) => r.cluster).filter((c): c is string => c !== undefined));
    if (observedClusters.size === 0) return pickCluster(slug, candidates, load, assigned);

    let best = candidates[0]!;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const c of candidates) {
      const own = relevant.filter((r) => r.cluster === c);
      const live = load.get(c);
      const queuePenalty = live ? (live.running + live.queued) * 15 : 0;
      if (own.length === 0) {
        // Unknown cluster gets gentle exploration score based on live queue load.
        const score = 120 + queuePenalty;
        if (score < bestScore) {
          bestScore = score;
          best = c;
        }
        continue;
      }
      const front = paretoFrontier(own);
      const bestWall = front.length > 0 ? Math.min(...front.map(wallLatencyS)) : 600;
      const failRate = own.filter((r) => r.outcome === "oom" || r.outcome === "timeout" || r.outcome === "failed").length / own.length;
      const cacheDiscount = c === sticky && taskClass === "build" ? 0.8 : 1.0;
      const score = (bestWall * (1 + failRate * 2) + queuePenalty) * cacheDiscount;
      if (score < bestScore) {
        bestScore = score;
        best = c;
      }
    }
    assigned.set(slug, best);
    return best;
  }

  /** Recommend the Pareto-optimal resource allocation `(cluster, cpus, memory_gib, gpus, time_limit_seconds)`. */
  recommend(query: ParetoQuery): ParetoRecommendation {
    const { slug, taskClass, backend, clusters = [], clusterLoad = new Map(), stickyCluster, defaults } = query;
    const assigned = new Map<string, string>(stickyCluster ? [[slug, stickyCluster]] : []);
    const chosenCluster = clusters.length > 0 ? this.pickBestCluster(slug, taskClass, backend, clusters, clusterLoad, assigned) : stickyCluster;

    const history = this.scopedHistory(slug, taskClass, backend);
    const baseline = baselineFor(taskClass, backend, defaults);
    if (history.length === 0) {
      return {
        point: this.clampToCluster({ ...(chosenCluster !== undefined && { cluster: chosenCluster }), ...baseline }, chosenCluster),
        basis: "baseline",
        frontierSize: 0,
        reason: `task-class baseline for ${taskClass}${backend ? ` (${backend})` : ""}`,
      };
    }

    // Hard safety lower bounds inferred from historical log peaks and failures.
    const oomMem = history.filter((o) => o.outcome === "oom").map((o) => o.requested.memory_gib);
    const rssPeaks = history.map((o) => o.peakRssGib).filter((x): x is number => x !== undefined);
    const minMemoryGib =
      oomMem.length > 0 || rssPeaks.length > 0
        ? Math.max(...(oomMem.length > 0 ? [Math.ceil(Math.max(...oomMem) * 1.5)] : [0]), ...(rssPeaks.length > 0 ? [Math.ceil(Math.max(...rssPeaks) * 1.25)] : [0]))
        : undefined;

    const timeoutLimits = history.filter((o) => o.outcome === "timeout").map((o) => o.requested.time_limit_seconds);
    const runDurations = history.map((o) => o.runS).filter((x): x is number => x !== undefined);
    const minTimeLimitS =
      timeoutLimits.length > 0 || runDurations.length > 0
        ? Math.max(...(timeoutLimits.length > 0 ? [Math.ceil(Math.max(...timeoutLimits) * 1.35)] : [0]), ...(runDurations.length > 0 ? [Math.ceil(Math.max(...runDurations) * 1.4)] : [0]))
        : undefined;

    const latest = history.at(-1)!;
    const frontier = paretoFrontier(history).filter(
      (f) =>
        (minMemoryGib === undefined || f.requested.memory_gib >= minMemoryGib) &&
        (minTimeLimitS === undefined || f.requested.time_limit_seconds >= minTimeLimitS),
    );

    const enforceFloors = (p: ResourcePoint): ResourcePoint => ({
      ...p,
      memory_gib: Math.max(p.memory_gib, minMemoryGib ?? 1),
      time_limit_seconds: Math.max(p.time_limit_seconds, minTimeLimitS ?? 60),
    });

    // Reactive adjustments from the latest observed log failure or waste.
    if (latest.outcome === "oom") {
      const bumped = enforceFloors({ ...latest.requested, memory_gib: Math.ceil(latest.requested.memory_gib * 1.75) });
      return {
        point: this.clampToCluster({ ...(chosenCluster !== undefined && { cluster: chosenCluster }), ...bumped }, chosenCluster),
        basis: "oom_recovery",
        ...(minMemoryGib !== undefined && { minMemoryGib }),
        ...(minTimeLimitS !== undefined && { minTimeLimitS }),
        frontierSize: frontier.length,
        reason: `last job OOM'd at ${latest.requested.memory_gib} GiB; scaled to ${bumped.memory_gib} GiB`,
      };
    }

    if (latest.outcome === "timeout") {
      const cpuHot = (latest.cpuUtilPct ?? 0) >= 70;
      const bumped = enforceFloors({
        ...latest.requested,
        cpus: cpuHot ? Math.min(defaults.cpus, Math.ceil(latest.requested.cpus * 1.5)) : latest.requested.cpus,
        time_limit_seconds: Math.ceil(latest.requested.time_limit_seconds * 1.5),
      });
      return {
        point: this.clampToCluster({ ...(chosenCluster !== undefined && { cluster: chosenCluster }), ...bumped }, chosenCluster),
        basis: "timeout_recovery",
        ...(minMemoryGib !== undefined && { minMemoryGib }),
        ...(minTimeLimitS !== undefined && { minTimeLimitS }),
        frontierSize: frontier.length,
        reason: `last job timed out at ${latest.requested.time_limit_seconds}s${cpuHot ? " (CPU-bound, scaled CPUs+time)" : ""}`,
      };
    }

    if (latest.outcome === "gpu_idle" && taskClass !== "port" && taskClass !== "bench") {
      const shed = enforceFloors({ ...latest.requested, gpus: 0 });
      return {
        point: this.clampToCluster({ ...(chosenCluster !== undefined && { cluster: chosenCluster }), ...shed }, chosenCluster),
        basis: "shed_unused_gpu",
        ...(minMemoryGib !== undefined && { minMemoryGib }),
        ...(minTimeLimitS !== undefined && { minTimeLimitS }),
        frontierSize: frontier.length,
        reason: `GPU idle in prior log (${latest.gpuUtilPct ?? 0}%): dropped GPUs for ${taskClass}`,
      };
    }

    if (latest.outcome === "overqueued") {
      const lighter = enforceFloors({
        ...latest.requested,
        cpus: Math.max(2, Math.ceil(latest.requested.cpus * 0.6)),
        memory_gib: Math.max(minMemoryGib ?? 4, Math.ceil(latest.requested.memory_gib * 0.75)),
      });
      return {
        point: this.clampToCluster({ ...(chosenCluster !== undefined && { cluster: chosenCluster }), ...lighter }, chosenCluster),
        basis: "decongest",
        ...(minMemoryGib !== undefined && { minMemoryGib }),
        ...(minTimeLimitS !== undefined && { minTimeLimitS }),
        frontierSize: frontier.length,
        reason: `queue wait (${latest.queueS ?? "?"}s) > 2x run (${latest.runS ?? "?"}s); slimmed request`,
      };
    }

    // Explore downsizing over-provisioned CPUs when utilization log was low (< 30% on >= 8 CPUs).
    if (latest.outcome === "ok" && latest.cpuUtilPct !== undefined && latest.cpuUtilPct < 30 && latest.requested.cpus >= 8) {
      const slim = enforceFloors({ ...latest.requested, cpus: Math.max(2, Math.ceil(latest.requested.cpus * 0.5)) });
      return {
        point: this.clampToCluster({ ...(chosenCluster !== undefined && { cluster: chosenCluster }), ...slim }, chosenCluster),
        basis: "downsize_probe",
        ...(minMemoryGib !== undefined && { minMemoryGib }),
        ...(minTimeLimitS !== undefined && { minTimeLimitS }),
        frontierSize: frontier.length,
        reason: `prior CPU util was only ${latest.cpuUtilPct}% on ${latest.requested.cpus} CPUs; probing ${slim.cpus} CPUs`,
      };
    }

    // Pick balanced Pareto knee among feasible non-dominated points.
    if (frontier.length > 0) {
      const minW = Math.min(...frontier.map(wallLatencyS));
      const maxW = Math.max(...frontier.map(wallLatencyS));
      const minC = Math.min(...frontier.map(computeCost));
      const maxC = Math.max(...frontier.map(computeCost));
      const spanW = Math.max(1, maxW - minW);
      const spanC = Math.max(1, maxC - minC);
      const knee = [...frontier].sort((a, b) => {
        const dA = Math.hypot((wallLatencyS(a) - minW) / spanW, (computeCost(a) - minC) / spanC);
        const dB = Math.hypot((wallLatencyS(b) - minW) / spanW, (computeCost(b) - minC) / spanC);
        return dA - dB;
      })[0]!;
      const chosen = enforceFloors(knee.requested);
      const targetCluster = chosenCluster ?? chosen.cluster;
      return {
        point: this.clampToCluster({ ...(targetCluster !== undefined && { cluster: targetCluster }), ...chosen }, targetCluster),
        basis: "pareto_knee",
        ...(minMemoryGib !== undefined && { minMemoryGib }),
        ...(minTimeLimitS !== undefined && { minTimeLimitS }),
        frontierSize: frontier.length,
        reason: `Pareto knee across ${frontier.length} optimal point(s) (wall=${wallLatencyS(knee)}s, ${chosen.cpus}c/${chosen.memory_gib}G/${chosen.gpus}g)`,
      };
    }

    const safeBase = enforceFloors(baseline);
    return {
      point: this.clampToCluster({ ...(chosenCluster !== undefined && { cluster: chosenCluster }), ...safeBase }, chosenCluster),
      basis: "baseline",
      ...(minMemoryGib !== undefined && { minMemoryGib }),
      ...(minTimeLimitS !== undefined && { minTimeLimitS }),
      frontierSize: 0,
      reason: `safe baseline respecting floors`,
    };
  }

  /** Format compact directive injected into agent prompts so agents follow Spur's Pareto choice & report job logs. */
  promptBlock(query: ParetoQuery): string {
    const rec = this.recommend(query);
    const { point, basis, minMemoryGib, minTimeLimitS, reason } = rec;
    const floors = [minMemoryGib !== undefined && `min_mem=${minMemoryGib}GiB`, minTimeLimitS !== undefined && `min_time=${minTimeLimitS}s`].filter(Boolean).join(", ");
    const spec = `${point.cluster ? `cluster=${point.cluster}, ` : ""}cpus=${point.cpus}, memory_gib=${point.memory_gib}, gpus=${point.gpus}, time_limit_seconds=${point.time_limit_seconds}`;
    return (
      `SPUR RESOURCE BRAIN (molq submits; Spur decides): for ${query.taskClass}${query.backend ? `/${query.backend}` : ""}, use [${spec}] (${basis}: ${reason}${floors ? `; floors: ${floors}` : ""}). ` +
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
