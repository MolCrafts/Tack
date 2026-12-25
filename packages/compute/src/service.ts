/**
 * The compute service, in the long-lived host (tack web): submit through
 * molq, keep the ledger, poll unfinished jobs, and carry each job in its
 * session as a DSH job, so the session's Jobs control lists it, an agent
 * waits on it with job_wait, and the session hears when it ends. After a
 * restart the unfinished jobs are carried again.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { projectDir } from "@tack/devkit";
import type { ComputeConfig } from "./config.js";
import { type ComputeJob, type JobState, type KvTable, stateOf, TERMINAL } from "./ledger.js";
import type { Molq, MolqReply } from "./molq.js";
import { buildSpec, clusterOf, type JobRequest } from "./spec.js";

interface JobHandle {
  id: string;
  append(text: string, options?: { channel?: string }): void;
  updateProgress(line: string): void;
}

/** The slice of DSH's job registry the service uses. */
export interface Jobs {
  start(spec: {
    kind: string;
    label: string;
    owner?: unknown;
    run(job: JobHandle): { cancel(reason?: string): void; done: Promise<{ status: string; detail?: string; result?: string }> };
  }): string;
}

export interface ServiceDeps {
  config: () => ComputeConfig;
  molq: Molq;
  table: KvTable<ComputeJob>;
  /** DSH's job registry, when this host has one. */
  jobs?: () => Jobs | undefined;
  /** Make the session's agent live (so it can own a job); false when it cannot be resumed. */
  ensureSession?: (sessionId: string) => Promise<boolean>;
  /** The directory a session works in. */
  workspace?: (sessionId: string) => Promise<string>;
  logger: { warn(message: string): void; info?(message: string): void };
  now?: () => Date;
}

export interface SubmitRequest extends JobRequest {
  label: string;
  sessionId: string;
  plugin: string;
  /** molq project root (the job's run directory parent); default `.tack/jobs/<id>` of the session's project. */
  projectRoot?: string;
  /** Idempotency: the same key returns the job already submitted. */
  requestKey?: string;
  /** A registered cluster; default the configured one. */
  cluster?: string;
}

type Listener = (job: ComputeJob) => void;

/** Finished jobs the ledger keeps. It is one file, written whole on every change, so it must not grow for ever. */
export const KEPT = 2000;

export class ComputeService {
  private readonly carried = new Map<string, { settle: (job: ComputeJob) => void; handle?: JobHandle }>();
  private readonly listeners = new Set<Listener>();
  /** Jobs on their way to molq: they hold a place before molq names them. */
  private readonly sending = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Clusters with a pass over their jobs under way. */
  private readonly polling = new Set<string>();
  /** Ends every `waitFor` still held. */
  private readonly waits = new Set<() => void>();
  private stopped = false;

  constructor(private readonly deps: ServiceDeps) {}

  private now() {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(filter: { sessionId?: string } = {}): ComputeJob[] {
    return [...this.deps.table.entries()]
      .map(([, job]) => job)
      .filter((job) => filter.sessionId === undefined || job.sessionId === filter.sessionId)
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
  }

  get(id: string): ComputeJob | undefined {
    return this.deps.table.get(id);
  }

  /** The job once it has ended, or as it is after `ms`, or when `signal` says the asker is gone. */
  async waitFor(id: string, ms: number, signal?: AbortSignal): Promise<ComputeJob | undefined> {
    const job = this.get(id);
    if (job === undefined || TERMINAL.has(job.state) || signal?.aborted === true || this.stopped) return job;
    await new Promise<void>((settle) => {
      const over = () => {
        clearTimeout(timer);
        unlisten();
        signal?.removeEventListener("abort", over);
        this.waits.delete(over);
        settle();
      };
      const timer = setTimeout(over, ms);
      const unlisten = this.onChange((changed) => {
        if (changed.id === id && TERMINAL.has(changed.state)) over();
      });
      signal?.addEventListener("abort", over);
      this.waits.add(over);
    });
    return this.get(id);
  }

  /** The job molq knows by this ref (its `run_id`). */
  byRef(ref: Record<string, unknown>): ComputeJob | undefined {
    const runId = ref.run_id;
    return typeof runId === "string" ? this.list().find((job) => job.ref?.run_id === runId) : undefined;
  }

  /** The compute configuration, read now. */
  settings(): ComputeConfig {
    return this.deps.config();
  }

  /** Image preparation (`molq-image`) for the registered cluster. */
  image(action: "plan" | "prepare" | "resolve", input: { profile?: unknown; lock?: unknown; reference?: string }) {
    return this.deps.molq.image(action, input);
  }

  /** Drop the oldest finished jobs beyond `KEPT`; what molq staged back stays on disk. */
  private async trim(): Promise<void> {
    const ended = (job: ComputeJob) => job.endedAt ?? job.updatedAt;
    const finished = this.list().filter((job) => TERMINAL.has(job.state)).sort((a, b) => ended(b).localeCompare(ended(a)));
    for (const { id } of finished.slice(KEPT)) await this.deps.table.delete(id);
  }

  private async save(job: ComputeJob): Promise<ComputeJob> {
    job.updatedAt = this.now();
    await this.deps.table.put(job.id, job);
    for (const listener of this.listeners) listener(job);
    if (TERMINAL.has(job.state)) {
      this.carried.get(job.id)?.settle(job);
      this.release();
      await this.trim();
    }
    return job;
  }

  async submit(request: SubmitRequest): Promise<ComputeJob> {
    const config = this.deps.config();
    const cluster = clusterOf(config, request.cluster);
    const requestKey = request.requestKey ?? `tack-${randomUUID()}`;
    // Before the look at the ledger: nothing may come between that and the job's own entry.
    const workspace = request.projectRoot === undefined ? await this.deps.workspace?.(request.sessionId) : undefined;
    const existing = this.list().find((job) => job.requestKey === requestKey);
    if (existing !== undefined) return existing;
    const id = `c-${randomUUID().slice(0, 12)}`;
    const projectRoot = request.projectRoot ?? (workspace === undefined ? undefined : projectDir(workspace, "jobs", id));
    if (projectRoot === undefined) throw new Error("name the job's project_root: this host knows no directory of the session");
    mkdirSync(projectRoot, { recursive: true });
    const spec = buildSpec({ ...request, name: request.name ?? `tack-${request.label}`.replace(/[^\w.-]+/gu, "-").slice(0, 60) }, config.defaultImage, cluster);
    const now = this.now();
    const job: ComputeJob = { id, label: request.label, sessionId: request.sessionId, plugin: request.plugin, cluster: cluster.name, projectRoot, requestKey, spec, state: "submitting", submittedAt: now, updatedAt: now };
    await this.save(job);
    if (this.free(job.cluster) > 0 && this.held(job.cluster).length === 0) return this.send(job);
    job.state = "queued";
    job.rawState = `waiting in Tack: ${config.maxLive[job.cluster]} jobs at once on ${job.cluster}`;
    await this.save(job);
    await this.carry(job);
    this.release();
    return job;
  }

  /** Places left on a cluster under `maxLive`. */
  private free(cluster: string): number {
    const most = this.deps.config().maxLive[cluster];
    if (most === undefined) return Number.POSITIVE_INFINITY;
    return most - this.list().filter((job) => job.cluster === cluster && !TERMINAL.has(job.state) && (job.ref !== undefined || this.sending.has(job.id))).length;
  }

  /** Jobs waiting here for a place, oldest first. */
  private held(cluster?: string): ComputeJob[] {
    return this.list()
      .filter((job) => job.state === "queued" && job.ref === undefined && !this.sending.has(job.id) && (cluster === undefined || job.cluster === cluster))
      .reverse();
  }

  /** Submit waiting jobs while there are places. */
  private release(): void {
    for (const job of this.held()) {
      if (this.free(job.cluster) <= 0) continue;
      this.sendLater(job);
    }
  }

  /** `send`, with nobody waiting for it. */
  private sendLater(job: ComputeJob): void {
    void this.send(job).catch((error: unknown) => this.deps.logger.warn(`tack-compute: submit of ${job.id} failed: ${String(error)}`));
  }

  private async send(job: ComputeJob): Promise<ComputeJob> {
    this.sending.add(job.id);
    try {
      return await this.handOver(job);
    } finally {
      this.sending.delete(job.id);
    }
  }

  private async handOver(job: ComputeJob): Promise<ComputeJob> {
    let reply: MolqReply;
    try {
      reply = await this.deps.molq.submit(job.cluster, job.projectRoot, job.spec, job.requestKey);
    } catch (error) {
      // Never reached molq (no space for the spec, a broken compute.json): over, or it would stay "submitting" for good.
      reply = { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
    }
    // Shutting down takes molq's process along: that says nothing about the job, which the next start hands over again.
    if (!reply.ok && this.stopped) return job;
    // Cancelled while it was on its way: molq has it now, so it is cancelled there.
    const cancelled = this.get(job.id)?.state === "cancelled";
    if (!reply.ok) {
      if (cancelled) return this.get(job.id)!;
      job.state = "failed";
      job.error = errorText(reply.error) ?? "molq refused the job";
      job.endedAt = this.now();
      await this.save(job);
      return job;
    }
    if (cancelled) {
      const ref = reply.result?.ref as Record<string, unknown> | undefined;
      const stopped = ref === undefined ? undefined : await this.deps.molq.cancel(ref);
      if (stopped?.ok === false) this.deps.logger.warn(`tack-compute: ${job.id} was cancelled on its way, but molq could not cancel it: ${stopped.error?.message ?? "?"}`);
      return this.get(job.id)!;
    }
    job.ref = reply.result?.ref as Record<string, unknown> | undefined;
    const snapshot = (reply.result?.snapshot ?? {}) as Record<string, unknown>;
    job.state = job.ref === undefined ? "failed" : stateOf(snapshot);
    if (job.ref === undefined) job.error = "molq accepted the job but returned no ref";
    job.rawState = snapshot.raw_state as string | undefined;
    await this.save(job);
    await this.carry(job);
    return job;
  }

  /** Carry a job in its session as a DSH job, settled when the ledger says it ended. */
  async carry(job: ComputeJob): Promise<void> {
    const jobs = this.deps.jobs?.();
    if (jobs === undefined || this.carried.has(job.id) || TERMINAL.has(job.state)) return;
    if (this.deps.ensureSession !== undefined && !(await this.deps.ensureSession(job.sessionId))) return;
    // Opening the session takes a while: the job may have ended, or been carried, since.
    const current = this.get(job.id);
    if (current === undefined || TERMINAL.has(current.state) || this.carried.has(job.id)) return;
    let settle!: (job: ComputeJob) => void;
    const ended = new Promise<ComputeJob>((resolve) => {
      settle = resolve;
    });
    const entry: { settle: (job: ComputeJob) => void; handle?: JobHandle } = { settle };
    this.carried.set(job.id, entry);
    try {
      const dshJobId = jobs.start({
        kind: "compute",
        label: `${job.label} (${job.cluster})`,
        owner: job.sessionId,
        run: (handle) => {
          entry.handle = handle;
          handle.append(`compute job ${job.id} on ${job.cluster}; run directory ${runDir(job) ?? job.projectRoot}\n`);
          handle.updateProgress(current.state);
          return {
            cancel: () => {
              void this.cancel(job.id).catch((error: unknown) => this.deps.logger.warn(`tack-compute: cancel ${job.id} failed: ${String(error)}`));
            },
            done: ended.then((final) => {
              this.carried.delete(final.id);
              const summary = describe(final);
              if (final.state === "completed") return { status: "completed", detail: final.cluster, result: summary };
              if (final.state === "cancelled") return { status: "killed", detail: summary };
              return { status: "failed", detail: summary };
            }),
          };
        },
      });
      job.dshJobId = current.dshJobId = dshJobId;
      await this.deps.table.put(job.id, current);
    } catch (error) {
      this.carried.delete(job.id);
      this.deps.logger.warn(`tack-compute: could not carry ${job.id} in session ${job.sessionId}: ${String(error)}`);
    }
  }

  async cancel(id: string): Promise<ComputeJob> {
    let job = this.get(id);
    if (job === undefined) throw new Error(`no compute job ${id}`);
    if (TERMINAL.has(job.state)) return job;
    if (job.ref !== undefined) {
      const reply = await this.deps.molq.cancel(job.ref);
      if (!reply.ok) throw new Error(reply.error?.message ?? "molq could not cancel the job");
      // It may have ended by itself in the meantime.
      job = this.get(id) ?? job;
      if (TERMINAL.has(job.state)) return job;
    }
    job.state = "cancelled";
    job.endedAt = this.now();
    return this.save(job);
  }

  /**
   * Drop finished jobs from the ledger: the named ones, or every finished job
   * of a session (one that was deleted, say). What molq staged back stays on
   * disk. A job still queued or running is refused: cancel it first.
   */
  async delete(selector: { ids?: string[]; sessionId?: string }): Promise<{ deleted: string[]; refused: { id: string; reason: string }[] }> {
    const deleted: string[] = [];
    const refused: { id: string; reason: string }[] = [];
    const ids = selector.ids ?? this.list({ ...(selector.sessionId !== undefined && { sessionId: selector.sessionId }) }).map((job) => job.id);
    if (selector.ids === undefined && selector.sessionId === undefined) throw new Error("name the jobs to delete, or a session");
    for (const id of ids) {
      const job = this.get(id);
      if (job === undefined) refused.push({ id, reason: "no such job" });
      else if (!TERMINAL.has(job.state)) refused.push({ id, reason: `${job.state}: cancel it first` });
      else {
        await this.deps.table.delete(id);
        deleted.push(id);
      }
    }
    return { deleted, refused };
  }

  async logs(id: string, stream: "stdout" | "stderr" = "stdout"): Promise<string> {
    const job = this.get(id);
    if (job?.ref === undefined) throw new Error(`no submitted compute job ${id}`);
    const reply = await this.deps.molq.logs(job.ref, stream);
    if (!reply.ok) {
      // Some clusters (Lavas) serve no live logs: read what molq staged back into the job directory.
      const staged = runDir(job) === undefined ? undefined : join(runDir(job)!, stream);
      if (staged !== undefined && existsSync(staged)) return readFileSync(staged, "utf8");
      throw new Error(`${reply.error?.message ?? "molq could not read the logs"}${TERMINAL.has(job.state) ? "" : " (the output is staged back when the job ends)"}`);
    }
    const text = reply.result?.text ?? reply.result?.content ?? reply.result?.data;
    return typeof text === "string" ? text : JSON.stringify(reply.result, null, 2);
  }

  /** One pass over unfinished jobs, the clusters side by side: one that hangs holds up only its own jobs. */
  async poll(): Promise<void> {
    this.release();
    const clusters = new Map<string, ComputeJob[]>();
    for (const job of this.list()) {
      if (!TERMINAL.has(job.state) && job.ref !== undefined) clusters.set(job.cluster, [...(clusters.get(job.cluster) ?? []), job]);
    }
    await Promise.all([...clusters].map(([cluster, jobs]) => this.pollCluster(cluster, jobs)));
  }

  private async pollCluster(cluster: string, jobs: readonly ComputeJob[]): Promise<void> {
    if (this.polling.has(cluster)) return;
    this.polling.add(cluster);
    try {
      for (const { id, ref } of jobs) {
        const reply = await this.deps.molq.status(ref!);
        if (!reply.ok) {
          this.deps.logger.warn(`tack-compute: status of ${id} failed: ${reply.error?.message ?? "?"}`);
          continue;
        }
        // Cancelled (or deleted) while molq was asked: that answer is older.
        const job = this.get(id);
        if (job === undefined || TERMINAL.has(job.state)) continue;
        const snapshots = (reply.result?.snapshots as Record<string, unknown>[] | undefined) ?? [];
        const snapshot = snapshots[0] ?? (reply.result as Record<string, unknown>);
        const state: JobState = stateOf(snapshot);
        const changed = state !== job.state || snapshot.raw_state !== job.rawState;
        if (!changed) continue;
        job.state = state;
        job.rawState = snapshot.raw_state as string | undefined;
        job.diagnostic = snapshot.native_diagnostic;
        job.exitCode = (snapshot.exit_code as number | null | undefined) ?? null;
        if (TERMINAL.has(state)) job.endedAt = (snapshot.ended_at as string | undefined) ?? this.now();
        const carried = this.carried.get(job.id)?.handle;
        carried?.append(`${this.now()} ${state} (${job.rawState ?? "?"})\n`);
        carried?.updateProgress(state);
        await this.save(job);
      }
    } finally {
      this.polling.delete(cluster);
    }
  }

  /** Carry unfinished jobs again, hand over the ones a stop cut short, and poll on the configured cadence. */
  async start(): Promise<void> {
    this.stopped = false;
    const unfinished = this.list().filter((job) => !TERMINAL.has(job.state));
    // On their way to molq when the last process ended: molq may have them or not, and tells by the request key.
    // They keep the places they had. Jobs waiting here ("queued") go out with the first poll.
    const cut = unfinished.filter((job) => job.state === "submitting" && job.ref === undefined);
    for (const job of cut) this.sending.add(job.id);
    for (const job of unfinished) await this.carry(job);
    if (this.stopped) return;
    for (const { id } of cut) {
      this.sending.delete(id);
      const job = this.get(id);
      if (job?.state === "submitting") this.sendLater(job);
    }
    const tick = () => void this.poll().catch((error: unknown) => this.deps.logger.warn(`tack-compute: poll failed: ${String(error)}`));
    this.timer = setInterval(tick, this.deps.config().pollMs);
    this.timer.unref?.();
    tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    for (const end of [...this.waits]) end();
  }
}

/** molq's error message with its context (the platform's own reason), for the ledger. */
export function errorText(error: { message?: string } & Record<string, unknown> | undefined): string | undefined {
  if (error === undefined) return undefined;
  const { message, ...rest } = error;
  const context = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest).slice(0, 1500)}` : "";
  return `${message ?? "molq error"}${context}`;
}

/** Where molq stages the job's results back: `<project root>/.molq/jobs/<run id>`. */
export function runDir(job: ComputeJob): string | undefined {
  const runId = job.ref?.run_id;
  return typeof runId === "string" ? join(job.projectRoot, ".molq", "jobs", runId) : undefined;
}

export function describe(job: ComputeJob): string {
  const dir = runDir(job);
  return [
    `compute job ${job.id} "${job.label}": ${job.state}${job.rawState === undefined ? "" : ` (${job.rawState})`} on ${job.cluster}`,
    ...(dir === undefined ? [] : [`results: ${dir}`]),
    ...(job.error === undefined ? [] : [`error: ${job.error}`]),
    ...(job.diagnostic === undefined ? [] : [`diagnostic: ${JSON.stringify(job.diagnostic)}`]),
  ].join("\n");
}
