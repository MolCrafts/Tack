/**
 * Research's molab executions, each bound to the session that started it
 * (docs/specs/normalization.md, phase 4). When `molab_start_execution`
 * succeeds in a session, the execution is recorded here and carried as a
 * DSH job of kind `research` in that session: the Jobs control lists it,
 * `job_wait` follows it, the session hears when it ends, and the Research
 * tab opens with the session. The ledger is a storage domain; after a
 * restart the unfinished executions are carried again.
 */
import type { MolabClient, RunLocator } from "../molab/client.js";
import { Execution } from "../molab/schemas.js";

/** molab's terminal execution states. */
export const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

export interface SessionExecution extends RunLocator {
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

export interface SessionExecutionsDeps {
  table: KvTable<SessionExecution>;
  molab: Pick<MolabClient, "getRun" | "execution">;
  jobs: () => Jobs | undefined;
  ensureSession?: (sessionId: string) => Promise<boolean>;
  logger: { warn(message: string): void };
  now?: () => Date;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The execution a successful `molab_start_execution` returned: in its value's meta, or its result meta. */
export function startedExecution(result: unknown): Execution | undefined {
  if (!isRecord(result) || result.isError === true) return undefined;
  const candidates = [isRecord(result.value) ? result.value.meta : undefined, result.meta, result.value];
  for (const candidate of candidates) {
    const parsed = Execution.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

export class SessionExecutions {
  private readonly carried = new Map<string, { handle?: JobHandle; settle: (job: SessionExecution) => void }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;

  constructor(private readonly deps: SessionExecutionsDeps) {}

  private now() {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  list(filter: { sessionId?: string } = {}): SessionExecution[] {
    return [...this.deps.table.entries()]
      .map(([, job]) => job)
      .filter((job) => filter.sessionId === undefined || job.sessionId === filter.sessionId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** Record an execution a session started, and carry it there. */
  async started(sessionId: string, at: RunLocator, execution: Execution): Promise<SessionExecution> {
    const id = `${at.project}/${at.experiment}/${at.run}/${execution.id}`;
    const existing = this.deps.table.get(id);
    if (existing !== undefined) return existing;
    const now = this.now();
    const job: SessionExecution = {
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

  private async carry(job: SessionExecution): Promise<void> {
    const jobs = this.deps.jobs();
    if (jobs === undefined || this.carried.has(job.id) || TERMINAL.has(job.status)) return;
    if (this.deps.ensureSession !== undefined && !(await this.deps.ensureSession(job.sessionId))) return;
    let settle!: (job: SessionExecution) => void;
    const ended = new Promise<SessionExecution>((resolve) => (settle = resolve));
    const entry: { handle?: JobHandle; settle: (job: SessionExecution) => void } = { settle };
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
      this.deps.logger.warn(`tack-research: cannot carry ${job.id} in session ${job.sessionId}: ${String(error)}`);
    }
  }

  /** One pass over unfinished executions. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const job of this.list()) {
        if (TERMINAL.has(job.status)) continue;
        let view: Execution;
        try {
          // The run read first: molab reconciles a remote molq job there.
          await this.deps.molab.getRun(job);
          view = await this.deps.molab.execution(job, job.execution);
        } catch (error) {
          this.deps.logger.warn(`tack-research: status of ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (view.status === job.status) continue;
        const updatedAt = this.now();
        const next: SessionExecution = {
          ...job,
          status: view.status,
          updatedAt,
          ...(view.executor?.backend !== undefined && { backend: view.executor.backend }),
          ...(view.executor?.target !== undefined && { target: view.executor.target }),
          ...(view.error !== undefined && view.error !== null && { error: typeof view.error === "string" ? view.error : JSON.stringify(view.error).slice(0, 500) }),
          ...(TERMINAL.has(view.status) && { finishedAt: view.finishedAt ?? updatedAt }),
        };
        await this.deps.table.put(next.id, next);
        const entry = this.carried.get(next.id);
        entry?.handle?.append(`${next.updatedAt} ${next.status}\n`);
        entry?.handle?.updateProgress(next.status);
        if (TERMINAL.has(next.status)) entry?.settle(next);
      }
    } finally {
      this.polling = false;
    }
  }

  async start(pollMs: number): Promise<void> {
    for (const job of this.list()) if (!TERMINAL.has(job.status)) await this.carry(job);
    const tick = () => void this.poll().catch((error: unknown) => this.deps.logger.warn(`tack-research: poll failed: ${String(error)}`));
    this.timer = setInterval(tick, pollMs);
    this.timer.unref?.();
    tick();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
