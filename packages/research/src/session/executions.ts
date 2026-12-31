/**
 * Research's molab executions, each bound to the session that started it
 * (docs/specs/normalization.md, phase 4). When `molab_start_execution`
 * succeeds in a session, the execution is recorded here and carried as a
 * DSH job of kind `research` in that session: the Jobs control lists it,
 * `job_wait` follows it, the session hears when it ends, and the Research
 * tab opens with the session. The ledger is a storage domain with one file per
 * execution, so a headless run and the web host can both write it; after a
 * restart the web host carries the unfinished executions again.
 */
import { createHash } from "node:crypto";
import { type MolabClient, MolabError, type RunLocator } from "../molab/client.js";
import { Execution } from "../molab/schemas.js";
import { isUnknown, TERMINAL } from "./statuses.js";

/** Finished executions the ledger keeps: as many as @tack/compute keeps jobs. molab has them all. */
export const KEPT = 2000;
/** One read of molab: one that never answers must not hold up the others for ever. */
const READ_MS = 60_000;

/** The served scope an execution was started in. */
export interface Scope {
  server: string;
  id?: string;
  name?: string;
}

export interface SessionExecution extends RunLocator {
  /** `<project id>/<experiment id>/<run id>/<execution>`. */
  id: string;
  execution: string;
  sessionId: string;
  status: string;
  scope?: Scope;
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
  delete(key: string): Promise<unknown>;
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
  molab: Pick<MolabClient, "getRun" | "execution"> & { url?: string; scope?: MolabClient["scope"] };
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

/** A record's key, which names its file: any id as plain characters. */
export const keyOf = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 32);

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class SessionExecutions {
  private readonly carried = new Map<string, { handle?: JobHandle; settle: (job: SessionExecution) => void }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  /** Whether this process follows every execution of the ledger, or only those started in it. */
  private all = false;
  private readonly own = new Set<string>();
  /** What was last warned about an execution, so an outage is one line and not one every pass. */
  private readonly warned = new Map<string, string>();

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

  /** Record an execution a session started, and carry it there. However the call named the run, it is recorded by molab's ids. */
  async started(sessionId: string, at: RunLocator, execution: Execution): Promise<SessionExecution> {
    const [run, scope] = await Promise.all([
      this.deps.molab.getRun(at, AbortSignal.timeout(READ_MS)).catch(() => undefined),
      this.scope(),
    ]);
    const where: RunLocator = run === undefined ? { ...at, run: execution.runId } : { project: run.projectId, experiment: run.experimentId, run: run.id };
    const id = `${where.project}/${where.experiment}/${where.run}/${execution.id}`;
    const existing = this.deps.table.get(keyOf(id));
    if (existing !== undefined) return existing;
    const now = this.now();
    const job: SessionExecution = {
      ...where,
      id,
      execution: execution.id,
      sessionId,
      status: execution.status,
      ...(scope !== undefined && { scope }),
      ...(execution.executor?.backend !== undefined && { backend: execution.executor.backend }),
      ...(execution.executor?.target !== undefined && { target: execution.executor.target }),
      startedAt: now,
      updatedAt: now,
    };
    this.own.add(id);
    await this.save(job);
    await this.carry(job);
    return job;
  }

  /** The scope molab serves now; undefined when it does not say. */
  private async scope(): Promise<Scope | undefined> {
    const { molab } = this.deps;
    if (molab.url === undefined || molab.scope === undefined) return undefined;
    const served = await molab.scope().catch(() => undefined);
    return { server: molab.url, ...(served?.id !== undefined && { id: served.id }), ...(served !== undefined && { name: served.name }) };
  }

  private async save(job: SessionExecution): Promise<void> {
    await this.deps.table.put(keyOf(job.id), job);
    if (TERMINAL.has(job.status)) await this.trim();
  }

  /** Forget the oldest finished executions beyond {@link KEPT}. */
  private async trim(): Promise<void> {
    const finished = this.list().filter((job) => TERMINAL.has(job.status));
    for (const job of finished.slice(KEPT)) await this.deps.table.delete(keyOf(job.id));
  }

  private async carry({ id, sessionId }: SessionExecution): Promise<void> {
    const jobs = this.deps.jobs();
    if (jobs === undefined) return;
    if (this.deps.ensureSession !== undefined && !(await this.deps.ensureSession(sessionId))) return;
    // It may have ended, or been carried by another call, while its session opened.
    const job = this.deps.table.get(keyOf(id));
    if (job === undefined || this.carried.has(id) || TERMINAL.has(job.status)) return;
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
              if (final.status === "cancelled" || final.status === "stopped") return { status: "killed" as const, detail: summary };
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

  /** One pass over the unfinished executions this process follows. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const open = this.list().filter((job) => !TERMINAL.has(job.status) && (this.all || this.own.has(job.id)));
      for (const job of open) {
        try {
          await this.observe(job);
        } catch (error) {
          this.warnOnce(job.id, `tack-research: status of ${job.id}: ${said(error)}`);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private warnOnce(id: string, message: string): void {
    if (this.warned.get(id) !== message) this.deps.logger.warn(message);
    this.warned.set(id, message);
  }

  private async observe(job: SessionExecution): Promise<void> {
    let view: Execution;
    try {
      // The run read first: molab reconciles a remote molq job there.
      await this.deps.molab.getRun(job, AbortSignal.timeout(READ_MS));
      view = await this.deps.molab.execution(job, job.execution, AbortSignal.timeout(READ_MS));
    } catch (error) {
      // molab answers, and has no such run or attempt: another scope is served now, or it was deleted.
      if (error instanceof MolabError && error.status === 404) return this.lost(job, error);
      throw error;
    }
    if (isUnknown(view.status)) this.warnOnce(job.id, `tack-research: ${job.id} is ${view.status}, a state Tack does not know; it is followed on`);
    else this.warned.delete(job.id);
    if (view.status === job.status) return;
    const updatedAt = this.now();
    await this.changed({
      ...job,
      status: view.status,
      updatedAt,
      ...(view.executor?.backend !== undefined && { backend: view.executor.backend }),
      ...(view.executor?.target !== undefined && { target: view.executor.target }),
      ...(view.error !== undefined && view.error !== null && { error: typeof view.error === "string" ? view.error : JSON.stringify(view.error).slice(0, 500) }),
      ...(TERMINAL.has(view.status) && { finishedAt: view.finishedAt ?? updatedAt }),
    });
  }

  private async lost(job: SessionExecution, error: MolabError): Promise<void> {
    const now = await this.scope();
    const elsewhere = job.scope !== undefined && now !== undefined && (job.scope.server !== now.server || (now.id !== undefined && job.scope.id !== now.id));
    const place = (scope: Scope): string => `${scope.name ?? "?"} at ${scope.server}`;
    const why = elsewhere ? `it was started in ${place(job.scope!)}, and molab now serves ${place(now!)}; it may still be running there` : error.detail;
    const updatedAt = this.now();
    await this.changed({ ...job, status: "lost", updatedAt, finishedAt: updatedAt, error: `molab does not know this execution: ${why}` });
  }

  /** Write a record, then tell the job that carries it. */
  private async changed(next: SessionExecution): Promise<void> {
    await this.save(next);
    const entry = this.carried.get(next.id);
    entry?.handle?.append(`${next.updatedAt} ${next.status}\n`);
    entry?.handle?.updateProgress(next.status);
    if (!TERMINAL.has(next.status)) return;
    this.warned.delete(next.id);
    this.own.delete(next.id);
    entry?.settle(next);
  }

  private pass(): void {
    void this.poll().catch((error: unknown) => this.deps.logger.warn(`tack-research: poll failed: ${said(error)}`));
  }

  /** Follow the executions started in this process. */
  start(pollMs: number): void {
    this.timer = setInterval(() => this.pass(), pollMs);
    this.timer.unref?.();
  }

  /** Follow every unfinished execution of the ledger, each carried in its session again: the web host's part. */
  async adopt(): Promise<void> {
    this.all = true;
    for (const job of this.list()) if (!TERMINAL.has(job.status)) await this.carry(job);
    this.pass();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
