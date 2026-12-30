/**
 * The compute service, in the long-lived host (tack web): submit through
 * molq, keep the ledger, poll unfinished jobs, and carry each job in its
 * session as a DSH job, so the session's Jobs control lists it, an agent
 * waits on it with job_wait, and the session hears when it ends. After a
 * restart the unfinished jobs are carried again.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { projectDir, report } from "@tack/devkit";
import type { ComputeConfig } from "./config.js";
import { type ComputeJob, type JobState, type KvTable, stateOf, TERMINAL } from "./ledger.js";
import { type Molq, type MolqReply, undecided, unknownJob } from "./molq.js";
import { buildSpec, type JobRequest } from "./spec.js";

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
  /** molq project root (the job's run directory parent); default `.tack` of the session's project. */
  projectRoot?: string;
  /** Idempotency: the same key returns the job already submitted. */
  requestKey?: string;
  /** A cluster molq knows; default molq's `default_cluster`. */
  cluster?: string;
}

type Listener = (job: ComputeJob) => void;

/** A submission nobody could confirm is asked about again this long. After it molq may have forgotten the request key (it keeps an ended job three days), and asking would submit a second job. */
export const CONFIRM_MS = 24 * 3600_000;
/** molq answers, but has had no record of the job for this long: it is lost. Shorter gaps are a scheduler's own. */
export const ABSENT_MS = 3600_000;
/** The longest wait between two times an unconfirmed submission is handed over. */
const MAX_BACKOFF_MS = 600_000;

/** Finished jobs the ledger keeps. It is one file, written whole on every change, so it must not grow for ever. */
export const KEPT = 2000;

export class ComputeService {
  private readonly carried = new Map<string, { settle: (job: ComputeJob) => void; handle?: JobHandle }>();
  private readonly listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Clusters with a pass over their jobs under way. */
  private readonly polling = new Set<string>();
  private stopped = false;
  /** Submissions molq is being asked about now, and when to ask again about the unconfirmed ones. */
  private readonly handing = new Set<string>();
  private readonly again = new Map<string, { tries: number; at: number }>();
  /** What was last warned about a job's status, so an outage is one line and not one every pass. */
  private readonly warned = new Map<string, string>();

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

  /** Whether molq is being handed a job now: its service must not be restarted under that. */
  get submitting(): boolean {
    return this.handing.size > 0;
  }

  /** The job molq knows by this ref (its `run_id`); a job without one yet goes by its own id, which stays valid afterwards. */
  byRef(ref: Record<string, unknown>): ComputeJob | undefined {
    const runId = ref.run_id;
    return typeof runId === "string" ? (this.get(runId) ?? this.list().find((job) => job.ref?.run_id === runId)) : undefined;
  }

  /** Where a session's jobs keep their output: molq's project root. */
  async projectRootOf(sessionId: string): Promise<string> {
    const workspace = await this.deps.workspace?.(sessionId);
    if (workspace === undefined) throw new Error("name the job's project root: this host knows no directory of the session");
    return projectDir(workspace);
  }

  /** Images (`molq image`), made the way `cluster` says; default molq's `default_cluster`. */
  async image(cluster: string | undefined, action: "plan" | "build" | "resolve", input: { profile?: unknown; lock?: unknown; reference?: string }): Promise<MolqReply> {
    return this.deps.molq.image(await this.clusterOr(cluster), action, input);
  }

  private async clusterOr(named: string | undefined): Promise<string> {
    const cluster = named ?? (await this.deps.molq.defaultCluster());
    if (cluster === undefined) throw new Error("name a cluster, or set molq's default_cluster (`molq cluster list` shows what is registered)");
    return cluster;
  }

  /** Drop the oldest finished jobs beyond `KEPT`; the files they wrote stay on disk. */
  private async trim(): Promise<void> {
    const ended = (job: ComputeJob) => job.endedAt ?? job.updatedAt;
    const finished = this.list().filter((job) => TERMINAL.has(job.state)).sort((a, b) => ended(b).localeCompare(ended(a)));
    for (const { id } of finished.slice(KEPT)) await this.deps.table.delete(id);
  }

  /** Write a record, then tell of it: a write that fails leaves the job as it was, for the next pass. Records are never changed in place. */
  private async save(changed: ComputeJob): Promise<ComputeJob> {
    const job: ComputeJob = { ...changed, updatedAt: this.now() };
    const before = this.get(job.id);
    await this.deps.table.put(job.id, job);
    if (before !== undefined && (before.state !== job.state || before.rawState !== job.rawState)) {
      const carried = this.carried.get(job.id)?.handle;
      carried?.append(`${job.updatedAt} ${job.state} (${job.rawState ?? "?"})\n`);
      carried?.updateProgress(job.state);
    }
    for (const listener of this.listeners) listener(job);
    report({
      id: job.id,
      kind: "job",
      name: job.plugin,
      plugin: "compute",
      session: job.sessionId,
      at: Date.parse(job.endedAt ?? job.submittedAt),
      ...(TERMINAL.has(job.state) && { outcome: job.state === "completed" ? "ok" : job.state === "cancelled" ? "cancelled" : "failed" }),
    });
    if (TERMINAL.has(job.state)) {
      this.warned.delete(job.id);
      this.carried.get(job.id)?.settle(job);
      await this.trim();
    }
    return job;
  }

  async submit(request: SubmitRequest): Promise<ComputeJob> {
    const requestKey = request.requestKey ?? `tack-${randomUUID()}`;
    // Both before the look at the ledger: nothing may come between that and the job's own entry.
    const cluster = await this.clusterOr(request.cluster);
    const projectRoot = request.projectRoot ?? (await this.projectRootOf(request.sessionId));
    const existing = this.list().find((job) => job.requestKey === requestKey);
    if (existing !== undefined) return existing;
    const id = `c-${randomUUID().slice(0, 12)}`;
    mkdirSync(projectRoot, { recursive: true });
    const spec = buildSpec({ ...request, name: request.name ?? `tack-${request.label}`.replace(/[^\w.-]+/gu, "-").slice(0, 60) });
    const now = this.now();
    const job: ComputeJob = { id, label: request.label, sessionId: request.sessionId, plugin: request.plugin, cluster, projectRoot, requestKey, spec, state: "submitting", submittedAt: now, updatedAt: now };
    return this.handOver(id, () => this.save(job));
  }

  /** Give molq a job under its request key. Asked again with the same key molq answers for the job it has, so a submission it did not confirm is simply handed over again. */
  private async handOver(id: string, record: () => Promise<ComputeJob> | ComputeJob): Promise<ComputeJob> {
    this.handing.add(id);
    try {
      const job = await record();
      return await this.settleHandOver(job, await this.ask(job));
    } finally {
      this.handing.delete(id);
    }
  }

  private async ask(job: ComputeJob): Promise<MolqReply> {
    try {
      return await this.deps.molq.submit(job.cluster, job.projectRoot, job.spec, job.requestKey);
    } catch (error) {
      // Never reached molq: no space for the spec, a broken compute.json.
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
    }
  }

  private async settleHandOver(job: ComputeJob, reply: MolqReply): Promise<ComputeJob> {
    // It may have been cancelled, or deleted, on its way.
    const current = this.get(job.id);
    if (current === undefined) return job;
    // Shutting down takes molq's process along: that says nothing about the job, which the next start hands over again.
    if (!reply.ok && this.stopped) return current;
    const cancelled = current.state === "cancelled";
    if (!reply.ok && undecided(reply, current.unconfirmed === true)) {
      this.later(job.id);
      const saved = await this.save({ ...current, unconfirmed: true, diagnostic: reply.error });
      await this.carry(saved);
      return saved;
    }
    this.again.delete(job.id);
    const { unconfirmed: _settled, diagnostic: _said, ...known } = current;
    if (!reply.ok) {
      if (cancelled) return current.unconfirmed === true ? this.save(known) : current;
      return this.save({ ...known, state: "failed", error: errorText(reply.error) ?? "molq refused the job", endedAt: this.now() });
    }
    const ref = reply.result?.ref as Record<string, unknown> | undefined;
    // Cancelled while it was on its way: molq has it now, so it is cancelled there.
    if (cancelled) {
      const stopped = ref === undefined ? undefined : await this.deps.molq.cancel(ref);
      if (stopped?.ok === false) this.deps.logger.warn(`tack-compute: ${job.id} was cancelled on its way, but molq could not cancel it: ${stopped.error?.message ?? "?"}`);
      return current.unconfirmed === true ? this.save({ ...known, ...(ref !== undefined && { ref }) }) : current;
    }
    if (ref === undefined) return this.save({ ...known, state: "lost", error: "molq accepted the job but returned no ref", endedAt: this.now() });
    const snapshot = (reply.result?.snapshot ?? {}) as Record<string, unknown>;
    const state = stateOf(snapshot);
    const saved = await this.save({ ...known, ref, state, rawState: snapshot.raw_state as string | undefined, ...(TERMINAL.has(state) && { endedAt: (snapshot.ended_at as string | undefined) ?? this.now() }) });
    await this.carry(saved);
    return this.get(job.id) ?? saved;
  }

  /** When to hand an unconfirmed submission over again: at the polling pace, then less and less often. */
  private later(id: string): void {
    const tries = (this.again.get(id)?.tries ?? 0) + 1;
    this.again.set(id, { tries, at: Date.now() + Math.min(this.deps.config().pollMs * 2 ** (tries - 1), MAX_BACKOFF_MS) });
  }

  /** Hand the submissions over again that molq has not confirmed, also the cancelled ones: the job may be running there. */
  private async confirm(): Promise<void> {
    const open = this.list().filter((job) => job.ref === undefined && (job.state === "submitting" || job.unconfirmed === true) && !this.handing.has(job.id));
    await Promise.all(open.map(async (job) => {
      try {
        if (Date.parse(this.now()) - Date.parse(job.submittedAt) > CONFIRM_MS) return await this.giveUp(job);
        if ((this.again.get(job.id)?.at ?? 0) <= Date.now()) await this.handOver(job.id, () => job);
      } catch (error) {
        this.deps.logger.warn(`tack-compute: submit of ${job.id} failed: ${String(error)}`);
      }
    }));
  }

  private async giveUp({ unconfirmed: _open, ...job }: ComputeJob): Promise<void> {
    this.again.delete(job.id);
    await this.save(job.state === "cancelled" ? job : { ...job, state: "lost", endedAt: this.now(), error: "molq never confirmed this submission; look for it with `molq job list` before you submit it again" });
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
      const now = this.get(job.id);
      if (now !== undefined) await this.deps.table.put(job.id, { ...now, dshJobId });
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
    return this.save({ ...job, state: "cancelled", endedAt: this.now() });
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

  async logs(id: string, stream: "stdout" | "stderr" | "gpu" | "watchdog" = "stdout"): Promise<string> {
    const job = this.get(id);
    if (job?.ref === undefined) throw new Error(`no submitted compute job ${id}`);
    const reply = await this.deps.molq.logs(job.ref, stream);
    if (!reply.ok) throw new Error(reply.error?.message ?? "molq could not read the logs");
    const text = reply.result?.text ?? reply.result?.content ?? reply.result?.data;
    return typeof text === "string" ? text : JSON.stringify(reply.result, null, 2);
  }

  /** One pass over unfinished jobs, the clusters side by side: one that hangs holds up only its own jobs. */
  async poll(): Promise<void> {
    const clusters = new Map<string, ComputeJob[]>();
    for (const job of this.list()) {
      if (!TERMINAL.has(job.state) && job.ref !== undefined) clusters.set(job.cluster, [...(clusters.get(job.cluster) ?? []), job]);
    }
    await Promise.all([this.confirm(), ...[...clusters].map(([cluster, jobs]) => this.pollCluster(cluster, jobs))]);
  }

  private async pollCluster(cluster: string, jobs: readonly ComputeJob[]): Promise<void> {
    if (this.polling.has(cluster)) return;
    this.polling.add(cluster);
    try {
      for (const { id, ref } of jobs) {
        try {
          await this.observe(id, await this.deps.molq.status(ref!));
        } catch (error) {
          this.deps.logger.warn(`tack-compute: ${id} could not be brought up to date: ${String(error)}`);
        }
      }
    } finally {
      this.polling.delete(cluster);
    }
  }

  /** Bring one job up to what molq answered about it. */
  private async observe(id: string, reply: MolqReply): Promise<void> {
    // Cancelled (or deleted) while molq was asked: that answer is older.
    const job = this.get(id);
    if (job === undefined || TERMINAL.has(job.state)) return;
    const snapshots = (reply.result?.snapshots as Record<string, unknown>[] | undefined) ?? [];
    const snapshot = snapshots[0] ?? reply.result ?? {};
    const failure = reply.ok ? (snapshot.error as MolqReply["error"]) : (reply.error ?? {});
    if (failure !== undefined) {
      if (unknownJob(failure)) return void (await this.save({ ...job, state: "lost", error: errorText(failure), endedAt: this.now() }));
      const said = failure.message ?? "?";
      if (this.warned.get(id) !== said) this.deps.logger.warn(`tack-compute: status of ${id} failed: ${said}`);
      this.warned.set(id, said);
      return;
    }
    this.warned.delete(id);
    // molq answered and has no such job. A scheduler may miss one for a while; a record that is gone stays gone.
    if (snapshot.state === "unknown") {
      const absentSince = job.absentSince ?? this.now();
      if (Date.parse(this.now()) - Date.parse(absentSince) > ABSENT_MS) await this.save({ ...job, state: "lost", error: `molq has had no record of the job since ${absentSince}`, endedAt: this.now() });
      else if (job.absentSince === undefined) await this.save({ ...job, absentSince });
      return;
    }
    const state: JobState = stateOf(snapshot);
    // The diagnostic too: it says why a queued job does not start.
    const said = JSON.stringify(snapshot.native_diagnostic) !== JSON.stringify(job.diagnostic);
    if (state === job.state && snapshot.raw_state === job.rawState && !said && job.absentSince === undefined) return;
    const { absentSince: _seen, ...known } = job;
    await this.save({
      ...known,
      state,
      rawState: snapshot.raw_state as string | undefined,
      diagnostic: snapshot.native_diagnostic,
      exitCode: (snapshot.exit_code as number | null | undefined) ?? null,
      ...(TERMINAL.has(state) && { endedAt: (snapshot.ended_at as string | undefined) ?? this.now() }),
    });
  }

  /** Carry unfinished jobs again, hand over the ones a stop cut short, and poll on the configured cadence. */
  async start(): Promise<void> {
    this.stopped = false;
    const unfinished = this.list().filter((job) => !TERMINAL.has(job.state));
    for (const job of unfinished) await this.carry(job);
    if (this.stopped) return;
    // The first pass also hands over what was on its way to molq when the last process ended: molq may have it or not, and tells by the request key.
    const tick = () => void this.poll().catch((error: unknown) => this.deps.logger.warn(`tack-compute: poll failed: ${String(error)}`));
    this.timer = setInterval(tick, this.deps.config().pollMs);
    this.timer.unref?.();
    tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** molq's error message with its context (the platform's own reason), for the ledger. */
export function errorText(error: { message?: string } & Record<string, unknown> | undefined): string | undefined {
  if (error === undefined) return undefined;
  const { message, ...rest } = error;
  const context = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest).slice(0, 1500)}` : "";
  return `${message ?? "molq error"}${context}`;
}

/** Where the files are that the job wrote in its own directory: `<project root>/.molq/jobs/<run id>`. Its output is in molq. */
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
