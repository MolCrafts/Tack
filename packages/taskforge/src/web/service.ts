/**
 * Taskforge batches in tack web (docs/specs/normalization.md, phase 3):
 * this process runs every batch, so the browser, the agent and
 * `tack taskforge batch ...` all read the same state.
 *
 * - Each batch item belongs to a DSH session (opened for it in the batch's
 *   workspace and kept in the item's state). Each attempt of the item is a
 *   background job of kind `taskforge` in that session: its output is the
 *   batch's event log for the item, and cancelling it cancels the item.
 * - Taskforge's compute goes through the host's `@tack/compute` service and
 *   is carried in the item's session too (../shared/molq.ts).
 * - The batches this host knows are listed in `$TACK_HOME/taskforge/batches.json`;
 *   a batch that was running when tack web stopped resumes when it starts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { BatchRunner, readState, type BatchHooks, type BatchManifest, type BatchState, type ItemState } from "../batch/runner.js";
import type { TerminalStatus } from "@tack/lab";

interface JobHandle {
  append(text: string): void;
  updateProgress(text: string): void;
}

export interface Jobs {
  start(spec: { kind: string; label: string; owner: string; run(handle: JobHandle): { cancel(): void; done: Promise<{ status: "completed" | "killed" | "failed"; detail?: string; result?: string }> } }): string;
}

export interface HostDeps {
  /** `$TACK_HOME/taskforge/batches.json`. */
  registry: string;
  jobs: () => Jobs | undefined;
  exists: (sessionId: string) => Promise<boolean>;
  /** Open a titled session in a workspace directory; undefined when this host cannot. */
  open: (workspace: string, title: string) => Promise<string | undefined>;
  logger: { warn(message: string): void; info(message: string): void };
  /** Make a runner (tests replace it). */
  runner?: (manifest: BatchManifest, hooks: BatchHooks) => BatchRunner;
}

interface Known {
  dir: string;
  manifest: BatchManifest;
  running: boolean;
}

export interface BatchView {
  name: string;
  dir: string;
  running: boolean;
  updatedAt?: string;
  items: ItemState[];
}

type Outcome = { status: "completed" | "killed" | "failed"; detail?: string; result?: string };

const SUMMARY_KEYS = ["type", "status", "error", "signal", "decision", "session", "text", "answer", "reason", "note"];

/** One event line, short, for the item's job output. */
function eventLine(line: Record<string, unknown>): string {
  const at = typeof line.at === "string" ? line.at.slice(11, 19) : "";
  const parts = SUMMARY_KEYS.filter((key) => key !== "type" && line[key] !== undefined && line[key] !== null).map((key) => `${key}=${String(line[key]).replace(/\s+/gu, " ").slice(0, 300)}`);
  return `${at} ${String(line.type ?? "event")}${parts.length > 0 ? ` ${parts.join(" ")}` : ""}\n`;
}

export class TaskforgeHost {
  private readonly runners = new Map<string, BatchRunner>();
  /** Set while the host shuts down: running batches stay marked running, to resume next start. */
  private suspending = false;
  private readonly carried = new Map<string, { handle?: JobHandle; buffered: string[]; settle?: (outcome: Outcome) => void; final?: Outcome }>();

  constructor(private readonly deps: HostDeps) {}

  private known(): Known[] {
    try {
      const data = JSON.parse(readFileSync(this.deps.registry, "utf8")) as { batches?: Known[] };
      return Array.isArray(data.batches) ? data.batches : [];
    } catch {
      return [];
    }
  }

  private remember(update: (batches: Known[]) => Known[]): void {
    const batches = update(this.known());
    mkdirSync(dirname(this.deps.registry), { recursive: true });
    const temp = `${this.deps.registry}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, batches }, null, 2)}\n`);
    renameSync(temp, this.deps.registry);
  }

  /** Every batch this host ran, newest state first. */
  list(): BatchView[] {
    return this.known().map((batch) => {
      const runner = this.runners.get(batch.dir);
      const state: BatchState | undefined = runner?.state ?? readState(batch.dir);
      return { name: batch.manifest.name, dir: batch.dir, running: runner !== undefined, ...(state !== undefined && { updatedAt: state.updatedAt }), items: state === undefined ? [] : Object.values(state.items) };
    });
  }

  /** The batch items bound to a DSH session. */
  forSession(sessionId: string): { batch: string; dir: string; running: boolean; item: ItemState }[] {
    return this.list().flatMap((batch) => batch.items.filter((item) => item.dshSessionId === sessionId).map((item) => ({ batch: batch.name, dir: batch.dir, running: batch.running, item })));
  }

  /** The DSH session of the item that owns a flow task directory or controller session. */
  sessionOfTask(task: string, harnessSessionId?: string): string | undefined {
    const wanted = resolve(task);
    for (const batch of this.list()) {
      for (const item of batch.items) {
        if (item.dshSessionId === undefined) continue;
        if ((item.task !== undefined && (wanted === item.task || wanted.startsWith(`${item.task}/`))) || (harnessSessionId !== undefined && item.sessionId === harnessSessionId)) return item.dshSessionId;
      }
    }
    return undefined;
  }

  /** Start (or resume) a batch in this host. */
  async run(manifest: BatchManifest): Promise<BatchView> {
    const dir = resolve(manifest.dir);
    if (this.runners.has(dir)) throw Object.assign(new Error(`batch ${dir} is already running`), { status: 409 });
    const normalized = { ...manifest, dir };
    this.remember((batches) => [...batches.filter((batch) => batch.dir !== dir), { dir, manifest: normalized, running: true }]);
    const runner = (this.deps.runner ?? ((m, hooks) => new BatchRunner(m, hooks)))(normalized, this.hooks(normalized));
    this.runners.set(dir, runner);
    void runner
      .run()
      .catch((error: unknown) => this.deps.logger.warn(`taskforge: batch ${normalized.name} stopped: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        if (this.runners.get(dir) === runner) this.runners.delete(dir);
        if (!this.suspending) this.remember((batches) => batches.map((batch) => (batch.dir === dir ? { ...batch, running: false } : batch)));
      });
    return this.list().find((batch) => batch.dir === dir)!;
  }

  /** The batches that were running when this host last stopped: resumed (`resume`), or marked stopped until run again. */
  async start(resume: boolean): Promise<void> {
    this.suspending = false;
    const interrupted = this.known().filter((known) => known.running);
    if (!resume) {
      const dirs = new Set(interrupted.map((batch) => batch.dir));
      this.remember((batches) => batches.map((batch) => (dirs.has(batch.dir) ? { ...batch, running: false } : batch)));
      for (const batch of interrupted) this.deps.logger.info(`taskforge: ${batch.manifest.name} was running when Tack stopped; resumeOnStart is off, so it waits to be run again`);
      return;
    }
    for (const batch of interrupted) {
      await this.run(batch.manifest).catch((error: unknown) => this.deps.logger.warn(`taskforge: cannot resume ${batch.dir}: ${String(error)}`));
    }
  }

  /** Stop every batch without marking it stopped: it resumes on the next start. */
  async stopAll(): Promise<void> {
    this.suspending = true;
    await Promise.all([...this.runners.values()].map((runner) => runner.stop().catch(() => undefined)));
    this.runners.clear();
  }

  /** Stop one batch for good (it does not resume). */
  async stop(dir: string): Promise<boolean> {
    const key = resolve(dir);
    const runner = this.runners.get(key);
    this.remember((batches) => batches.map((batch) => (batch.dir === key ? { ...batch, running: false } : batch)));
    if (runner === undefined) return false;
    await runner.stop();
    this.runners.delete(key);
    return true;
  }

  /** A reply to an item (a decision answer, or words for its controller); the runner reads it at its next pass. */
  reply(dir: string, item: string, text: string, decision?: string): void {
    const key = resolve(dir);
    const batch = this.known().find((known) => known.dir === key);
    if (batch === undefined) throw Object.assign(new Error(`no batch ${dir} in this host`), { status: 404 });
    if (!batch.manifest.items.some((candidate) => candidate.id === item)) throw Object.assign(new Error(`batch ${batch.manifest.name} has no item ${item}`), { status: 404 });
    const inbox = join(key, "inbox");
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, `${Date.now()}-${randomUUID().slice(0, 8)}.json`), JSON.stringify({ item, text, ...(decision !== undefined && { decision }) }));
    // A finished batch reopens to take the reply.
    if (!this.runners.has(key)) void this.run(batch.manifest).catch((error: unknown) => this.deps.logger.warn(`taskforge: cannot reopen ${key}: ${String(error)}`));
  }

  async cancel(dir: string, item: string): Promise<boolean> {
    return (await this.runners.get(resolve(dir))?.cancelItem(item)) ?? false;
  }

  private hooks(manifest: BatchManifest): BatchHooks {
    const key = (id: string) => `${manifest.dir}\0${id}`;
    return {
      session: async (item, state) => {
        if (state.dshSessionId !== undefined && (await this.deps.exists(state.dshSessionId))) return state.dshSessionId;
        const workspace = this.runners.get(manifest.dir)?.root ?? manifest.dir;
        return this.deps.open(workspace, `Taskforge: ${manifest.name}/${item.id}`);
      },
      attemptStarted: (id, state) => {
        const jobs = this.deps.jobs();
        if (jobs === undefined || state.dshSessionId === undefined) return;
        const entry: { handle?: JobHandle; buffered: string[]; settle?: (outcome: Outcome) => void; final?: Outcome } = { buffered: [] };
        this.carried.set(key(id), entry);
        jobs.start({
          kind: "taskforge",
          label: `${manifest.name}/${id}`,
          owner: state.dshSessionId,
          run: (handle) => {
            entry.handle = handle;
            handle.append(`taskforge item ${id} of batch ${manifest.name}; task ${state.task ?? "?"}\n`);
            for (const text of entry.buffered.splice(0)) handle.append(text);
            return {
              cancel: () => void this.cancel(manifest.dir, id).catch((error: unknown) => this.deps.logger.warn(`taskforge: cancel ${id}: ${String(error)}`)),
              done: new Promise<Outcome>((settle) => {
                if (entry.final !== undefined) settle(entry.final);
                else entry.settle = settle;
              }),
            };
          },
        });
      },
      event: (id, line) => {
        const entry = this.carried.get(key(id));
        if (entry === undefined) return;
        const text = eventLine(line);
        if (entry.handle === undefined) entry.buffered.push(text);
        else entry.handle.append(text);
        const status = this.runners.get(manifest.dir)?.state.items[id]?.status;
        if (status !== undefined) entry.handle?.updateProgress(status);
      },
      attemptEnded: (id: string, status: TerminalStatus, error?: string) => {
        const entry = this.carried.get(key(id));
        if (entry === undefined) return;
        this.carried.delete(key(id));
        const state = this.runners.get(manifest.dir)?.state.items[id];
        const summary = `${manifest.name}/${id}: ${state?.status ?? status}${state?.signal !== undefined ? ` (${state.signal})` : ""}${state?.note !== undefined ? ` — ${state.note}` : ""}`;
        entry.final = status === "succeeded" ? { status: "completed", result: summary } : status === "interrupted" ? { status: "killed", detail: error ?? summary } : { status: "failed", detail: error ?? summary };
        entry.settle?.(entry.final);
      },
    };
  }
}

/** A manifest from a request: inline, or a path to its JSON file (relative dirs resolve against the file). */
export function readManifest(input: { manifest?: unknown; manifestPath?: unknown }): BatchManifest {
  if (typeof input.manifestPath === "string") {
    const path = resolve(input.manifestPath);
    if (!existsSync(path)) throw Object.assign(new Error(`no manifest at ${path}`), { status: 404 });
    const manifest = JSON.parse(readFileSync(path, "utf8")) as BatchManifest;
    return { ...manifest, dir: resolve(dirname(path), manifest.dir ?? basename(path, ".json")) };
  }
  if (typeof input.manifest === "object" && input.manifest !== null) return input.manifest as BatchManifest;
  throw Object.assign(new Error("run needs manifest (an object) or manifestPath"), { status: 400 });
}
