/**
 * Research's molab executions, each bound to the session that started it
 * (docs/specs/normalization.md, phase 4). When `molab_start_execution`
 * succeeds in a session, the execution is recorded here and carried as a
 * DSH job of kind `research` in that session: the Jobs control lists it,
 * `job_wait` follows it, the session hears when it ends, and the Research
 * tab opens with the session. The ledger is a storage domain; after a
 * restart the unfinished executions are carried again.
 */
import { type ExecutionView, type Locator, type MolabReader, TERMINAL } from "./molab.js";

export interface ResearchJob extends Locator {
  /** `<project>/<experiment>/<run>/<execution>`. */
  id: string;
  execution: string;
  sessionId: string;
  status: string;
  /** Where molab ran it: `local` (this machine) or a registered molq target. */
  backend?: string;
  target?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface KvTable<V> {
  get(key: string): V | undefined;
  entries(): IterableIterator<[string, V]>;
  put(key: string, value: V): Promise<void>;
}

interface JobHandle {
  append(text: string): void;
  updateProgress(text: string): void;
}

export interface Jobs {
  start(spec: { kind: string; label: string; owner: string; run(handle: JobHandle): { cancel(): void; done: Promise<{ status: "completed" | "killed" | "failed"; detail?: string; result?: string }> } }): string;
}

export interface ResearchJobsDeps {
  table: KvTable<ResearchJob>;
  molab: Pick<MolabReader, "execution">;
  jobs: () => Jobs | undefined;
  ensureSession?: (sessionId: string) => Promise<boolean>;
  logger: { warn(message: string): void };
  now?: () => Date;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The execution a successful `molab_start_execution` returned: in its value's meta, or its result meta. */
export function startedExecution(result: unknown): ExecutionView | undefined {
  if (!isRecord(result) || result.isError === true) return undefined;
  const candidates = [isRecord(result.value) ? result.value.meta : undefined, result.meta, result.value];
  for (const candidate of candidates) if (isRecord(candidate) && typeof candidate.id === "string" && typeof candidate.status === "string") return candidate as unknown as ExecutionView;
  return undefined;
}

export class ResearchJobs {
  private readonly carried = new Map<string, { handle?: JobHandle; settle: (job: ResearchJob) => void }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;

  constructor(private readonly deps: ResearchJobsDeps) {}

  private now() {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  list(filter: { sessionId?: string } = {}): ResearchJob[] {
    return [...this.deps.table.entries()]
      .map(([, job]) => job)
      .filter((job) => filter.sessionId === undefined || job.sessionId === filter.sessionId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** Record an execution a session started, and carry it there. */
  async started(sessionId: string, at: Locator, execution: ExecutionView): Promise<ResearchJob> {
    const id = `${at.project}/${at.experiment}/${at.run}/${execution.id}`;
    const existing = this.deps.table.get(id);
    if (existing !== undefined) return existing;
    const now = this.now();
    const job: ResearchJob = {
      ...at,
      id,
      execution: execution.id,
      sessionId,
      status: execution.status,
      ...(execution.executor?.backend !== undefined && { backend: execution.executor.backend }),
      ...(execution.executor?.target !== undefined && { target: execution.executor.target }),
      startedAt: now,
      updatedAt: now,
    };
    await this.deps.table.put(id, job);
    await this.carry(job);
    return job;
  }

  private async carry(job: ResearchJob): Promise<void> {
    const jobs = this.deps.jobs();
    if (jobs === undefined || this.carried.has(job.id) || TERMINAL.has(job.status)) return;
    if (this.deps.ensureSession !== undefined && !(await this.deps.ensureSession(job.sessionId))) return;
    let settle!: (job: ResearchJob) => void;
    const ended = new Promise<ResearchJob>((resolve) => (settle = resolve));
    const entry: { handle?: JobHandle; settle: (job: ResearchJob) => void } = { settle };
    this.carried.set(job.id, entry);
    try {
      jobs.start({
        kind: "research",
        label: `${job.experiment}/${job.run} ${job.execution}${job.target !== undefined ? ` (${job.target})` : ""}`,
        owner: job.sessionId,
        run: (handle) => {
          entry.handle = handle;
          handle.append(`molab execution ${job.execution} of ${job.project}/${job.experiment}/${job.run}; ${job.backend === "local" ? "runs on the molab host (target local), not through molq" : `target ${job.target ?? "?"}`}\n`);
          handle.updateProgress(job.status);
          return {
            // Cancelling is the agent's or the person's call through molab (molab_cancel_execution); the job only follows.
            cancel: () => handle.append("this job follows a molab execution; cancel it with molab_cancel_execution\n"),
            done: ended.then((final) => {
              this.carried.delete(final.id);
              const summary = `${final.project}/${final.experiment}/${final.run} ${final.execution}: ${final.status}${final.error !== undefined ? ` (${final.error})` : ""}`;
              if (final.status === "succeeded") return { status: "completed" as const, result: summary };
              if (final.status === "cancelled") return { status: "killed" as const, detail: summary };
              return { status: "failed" as const, detail: summary };
            }),
          };
        },
      });
    } catch (error) {
      this.carried.delete(job.id);
      this.deps.logger.warn(`tack-research-jobs: cannot carry ${job.id} in session ${job.sessionId}: ${String(error)}`);
    }
  }

  /** One pass over unfinished executions. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const job of this.list()) {
        if (TERMINAL.has(job.status)) continue;
        let view: ExecutionView;
        try {
          view = await this.deps.molab.execution(job, job.execution);
        } catch (error) {
          this.deps.logger.warn(`tack-research-jobs: status of ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (view.status === job.status) continue;
        job.status = view.status;
        job.updatedAt = this.now();
        if (view.executor?.backend !== undefined) job.backend = view.executor.backend;
        if (view.executor?.target !== undefined) job.target = view.executor.target;
        if (view.error !== undefined && view.error !== null) job.error = typeof view.error === "string" ? view.error : JSON.stringify(view.error).slice(0, 500);
        if (TERMINAL.has(view.status)) job.finishedAt = view.finishedAt ?? this.now();
        await this.deps.table.put(job.id, job);
        const entry = this.carried.get(job.id);
        entry?.handle?.append(`${job.updatedAt} ${job.status}\n`);
        entry?.handle?.updateProgress(job.status);
        if (TERMINAL.has(job.status)) entry?.settle(job);
      }
    } finally {
      this.polling = false;
    }
  }

  async start(pollMs: number): Promise<void> {
    for (const job of this.list()) if (!TERMINAL.has(job.status)) await this.carry(job);
    const tick = () => void this.poll().catch((error: unknown) => this.deps.logger.warn(`tack-research-jobs: poll failed: ${String(error)}`));
    this.timer = setInterval(tick, pollMs);
    this.timer.unref?.();
    tick();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
