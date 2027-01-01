/**
 * The bot's engine: the only writer of tasks, triggers and effects.
 *
 *   intake(triggers)  dedupe → permission → attach to (or create) a task → queue it
 *   tick()            outbox → deferred events → poll (when due) → reconcile (when due) → stall check → dispatch
 *   attempt(task)     checkout → Rein reads → effects
 *
 * It only reads: a pull request's new commits, or a request for a review, end
 * in a review; everything else in a comment. With no `repos` it serves every
 * repository the GitHub App is installed on, and each repository's WORKFLOW.md
 * (`watch:`, on its default branch) says which events it wants handled unasked.
 *
 * Scheduling follows Symphony (bounded slots, failure backoff
 * `min(10 s·2^(n-1), cap)`, stall detection, reconcile against the tracker);
 * state is durable, so a restart can go on with interrupted work.
 */
import type { BotConfig } from "../config.js";
import type { Recorder } from "../lab.js";
import type { IssueSnapshot, Tracker } from "../tracker/types.js";
import type { Watch } from "../workflow.js";
import type { Workspaces } from "../workspace/workspaces.js";
import { Attempts, Cancelled, type Live, type Read } from "./attempts.js";
import { Board, FINISHED_STAGES, type Log } from "./board.js";
import { Checkouts } from "./checkouts.js";
import { type Disposition, Intake } from "./intake.js";
import { ACTIVE_STAGES, type EffectKind, type Task, type TaskStage, type Trigger } from "./model.js";
import { Outbox } from "./outbox.js";
import { Repositories } from "./repositories.js";
import type { Store } from "./store.js";

export type { Disposition, Log };

export interface EngineDeps {
  config: BotConfig;
  store: Store;
  tracker: Tracker;
  workspaces: Workspaces;
  read: Read;
  /** Writes each attempt as a run execution in the repository's workspace (../lab.ts). */
  recorder?: Recorder;
  log?: Log;
  now?: () => number;
}

const DAY_MS = 24 * 3600_000;
/** Counted from when GitHub last reported the event. */
const TRIGGER_RETENTION_MS = 30 * DAY_MS;
/** How long a finished task is kept, and how many a pass asks GitHub about (is its pull request still open?). */
const TASK_RETENTION_MS = 90 * DAY_MS;
const PRUNE_ASKS = 20;
/** A poll that brought nothing writes its cursor only this often: every write rewrites the store, and trigger ids dedupe what a restart reads again. */
const CURSOR_SAVE_MS = 10 * 60_000;

export class Engine {
  private readonly tracker: Tracker;
  private readonly board: Board;
  private readonly repositories: Repositories;
  private readonly intakes: Intake;
  private readonly checkouts: Checkouts;
  private readonly attempts: Attempts;
  private readonly outbox: Outbox;
  /** Each repository's polling cursor, and when it was last written to the store. */
  private readonly cursors = new Map<string, { value: string; savedAt: number }>();
  /** Finished tasks whose pull request was still open when last asked. */
  private readonly openPulls = new Map<string, number>();
  private lastPollAt = 0;
  private lastReconcileAt = 0;
  private lastPruneAt = 0;
  /** The scheduler pass under way. */
  private pass: Promise<void> | undefined;
  readonly health = { pollError: undefined as string | undefined, pollFailures: 0, lastPollAt: 0, tickError: undefined as string | undefined };

  constructor(deps: EngineDeps) {
    const { tracker, workspaces } = deps;
    this.tracker = tracker;
    const board = new Board(deps.config, deps.store, deps.log ?? (() => {}), deps.now ?? Date.now);
    this.board = board;
    this.repositories = new Repositories(board, tracker);
    this.intakes = new Intake(board, tracker, this.repositories, (task, stage, reason) => this.finish(task, stage, reason));
    this.checkouts = new Checkouts(board, workspaces, (key) => this.attempts.live.has(key));
    this.attempts = new Attempts({ board, tracker, workspaces, checkouts: this.checkouts, read: deps.read, ...(deps.recorder !== undefined && { recorder: deps.recorder }) });
    this.outbox = new Outbox(board, tracker);
  }

  get config(): BotConfig {
    return this.board.config;
  }

  get paused(): boolean {
    return this.board.store.global.get().paused;
  }

  repos(): string[] {
    return this.repositories.repos();
  }

  /**
   * Restart recovery. Work that was running when the host stopped, or queued
   * for it, carries on (resumeOnStart) or is left blocked until someone runs it
   * again; an interrupted attempt is closed either way.
   */
  async start(): Promise<void> {
    if (this.board.config.pollIntervalMs === 0 && this.board.config.webhookPath === "") this.board.log("warn", "pollIntervalMs is 0 and webhookPath is empty: no event reaches the rein from GitHub");
    await this.board.serial(async () => {
      // `paused: true` in the deployment is a switch that wins on every start; otherwise the last pause/resume stands.
      if (this.board.config.paused && !this.board.store.global.get().paused) await this.board.store.global.set({ ...this.board.store.global.get(), paused: true });
      for (const [, task] of this.board.store.tasks.entries()) {
        if (task.stage !== "running" && task.stage !== "queued") continue;
        const copy = structuredClone(task);
        // What a crashed host had given its reader is asked for again.
        copy.pending = [...(copy.consumed ?? []), ...copy.pending];
        delete copy.consumed;
        const last = copy.history.at(-1);
        if (last && last.endedAt === undefined) Object.assign(last, { endedAt: this.board.now(), outcome: "interrupted", error: "host restarted" });
        if (this.board.config.resumeOnStart) {
          copy.stage = "queued";
          copy.nextRunAt ??= this.board.now();
          this.board.log("info", `resumed ${copy.key} after restart`);
        } else {
          copy.stage = "blocked";
          delete copy.nextRunAt;
          copy.lastError = "Tack restarted and resumeOnStart is off: run it again to continue.";
          this.board.log("info", `left ${copy.key} blocked after restart (resumeOnStart is off)`);
        }
        await this.board.save(copy);
      }
    });
  }

  /** Stop dispatching and interrupt running readers; waits for them, and for the pass under way, to wind down. */
  async stop(): Promise<void> {
    const reason = new Error("host stopping");
    this.board.stopping.abort(reason);
    this.attempts.abortAll(reason);
    await this.pass;
    this.attempts.abortAll(reason); // what that pass still started
    await this.idle();
  }

  // ── Events and control (webhook, panel, tools) ───────────────────────────

  intake(triggers: readonly Trigger[]): Promise<Disposition[]> {
    return this.intakes.intake(triggers);
  }

  enqueue(spec: { repo: string; number: number; body: string }): Promise<Disposition> {
    return this.intakes.enqueue(spec);
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.board.serial(async () => this.board.store.global.set({ ...this.board.store.global.get(), paused }));
  }

  /** Run again: with nothing pending, the latest request is handled again. */
  async retry(key: string): Promise<Task | undefined> {
    return this.board.update(key, (task) => {
      if (task.stage === "running") return;
      const latest = task.notes[task.notes.length - 1];
      if (task.pending.length === 0 && latest !== undefined) task.pending = [latest.triggerId];
      task.stage = "queued";
      task.failures = 0;
      task.nextRunAt = this.board.now();
    });
  }

  async cancel(key: string): Promise<Task | undefined> {
    return this.board.serial(async () => {
      const task = this.board.store.tasks.get(key);
      if (task === undefined) return undefined;
      if (!FINISHED_STAGES.includes(task.stage)) return this.finish(task, "cancelled", "cancelled by the owner");
      await this.board.dropEffects(key, "cancelled by the owner");
      return task;
    });
  }

  /** Close out a task: stop its reader, drop what it still wanted to write and its workspace. Caller holds the lock. */
  private async finish(task: Task, stage: TaskStage, reason: string): Promise<Task> {
    const copy = structuredClone(task);
    this.attempts.live.get(copy.key)?.abort.abort(new Cancelled(reason));
    copy.stage = stage;
    copy.pending = [];
    delete copy.consumed;
    copy.summary = reason;
    await this.board.save(copy);
    await this.board.dropEffects(copy.key, reason);
    this.checkouts.dropWorkspace(copy.key);
    this.board.log("info", `${copy.key} → ${stage} (${reason})`);
    return copy;
  }

  // ── The scheduler pass ───────────────────────────────────────────────────

  async tick(): Promise<void> {
    if (this.pass !== undefined || this.board.stopped || this.paused) return;
    this.pass = this.runPass();
    try {
      await this.pass;
    } finally {
      this.pass = undefined;
    }
  }

  private async runPass(): Promise<void> {
    try {
      await this.outbox.runEffects();
      await this.intakes.retryDeferred();
      const now = this.board.now();
      if (this.board.config.pollIntervalMs === 0) await this.repositories.withoutPolling();
      else if (now - this.lastPollAt >= this.board.config.pollIntervalMs) {
        this.lastPollAt = now;
        await this.poll();
      }
      if (now - this.lastReconcileAt >= this.board.config.reconcileMs) {
        this.lastReconcileAt = now;
        await this.reconcile();
      }
      if (now - this.lastPruneAt >= 3600_000) {
        this.lastPruneAt = now;
        await this.prune();
      }
      this.attempts.checkStalls();
      await this.attempts.dispatch();
      this.health.tickError = undefined;
    } catch (error) {
      this.health.tickError = String(error);
      this.board.log("error", `tick: ${String(error)}`);
    }
  }

  private async poll(): Promise<void> {
    await this.repositories.discover();
    const errors: string[] = [];
    let polled = 0;
    for (const repo of this.repositories.repos()) {
      if (this.board.stopped) return;
      try {
        const known = this.cursors.get(repo);
        const since = known?.value ?? this.board.store.global.get().cursors[repo];
        const { triggers, cursor } = await this.tracker.poll(repo, since, await this.repositories.watchOf(repo));
        let news = known === undefined;
        for (const trigger of triggers) if ((await this.intakes.receive(trigger)) === "stored") news = true;
        const save = news || this.board.now() - known!.savedAt >= CURSOR_SAVE_MS;
        if (save) {
          await this.board.serial(async () => {
            const global = this.board.store.global.get();
            global.cursors[repo] = cursor;
            await this.board.store.global.set(global);
          });
        }
        this.cursors.set(repo, { value: cursor, savedAt: save ? this.board.now() : known!.savedAt });
        polled += 1;
      } catch (error) {
        const message = `${repo}: ${String(error)}`;
        errors.push(message);
        this.board.log("warn", `poll ${message}`);
      }
    }
    if (errors.length > 0) {
      this.health.pollFailures += 1;
      this.health.pollError = errors.join("\n");
    } else if (polled > 0) {
      this.health.pollFailures = 0;
      this.health.pollError = undefined;
    }
    if (polled > 0) this.health.lastPollAt = this.board.now();
  }

  /**
   * Symphony reconciliation: refresh every active task; stop the ones that ended
   * on GitHub. Polling watches active tasks only, so a blocked one that keeps a
   * checkout is asked about here too, or it would keep it for good.
   */
  private async reconcile(): Promise<void> {
    for (const task of this.board.all()) if (task.workspace !== undefined) this.checkouts.dropWorkspace(task.key);
    const open = this.board.all().filter((t) => ACTIVE_STAGES.includes(t.stage) || (t.stage === "blocked" && t.workspace !== undefined));
    for (const task of open) {
      if (this.board.stopped) return;
      let issue: IssueSnapshot | undefined;
      try {
        issue = await this.tracker.issue(task.repo, task.number);
      } catch (error) {
        this.board.log("warn", `reconcile ${task.key}: ${String(error)}`); // keep readers running on refresh failure
        continue;
      }
      await this.board.serial(async () => {
        const current = this.board.store.tasks.get(task.key);
        if (current === undefined || FINISHED_STAGES.includes(current.stage)) return;
        if (issue === undefined) return void (await this.finish(current, "cancelled", "issue no longer exists"));
        if (issue.state === "closed") return void (await this.finish(current, "cancelled", issue.merged ? "merged" : "closed"));
        if (current.stage !== "blocked" && (current.title !== issue.title || current.url !== issue.url)) await this.board.save({ ...structuredClone(current), title: issue.title, url: issue.url });
      });
    }
  }

  private async prune(): Promise<void> {
    await this.board.serial(async () => {
      const cutoff = this.board.now() - TRIGGER_RETENTION_MS;
      for (const [id, at] of [...this.board.store.triggers.entries()]) if (at < cutoff) await this.board.store.triggers.delete(id);
      for (const [id, effect] of [...this.board.store.effects.entries()]) if (effect.doneAt !== undefined && effect.doneAt < cutoff) await this.board.store.effects.delete(id);
    });
    await this.pruneTasks();
  }

  /** Drop tasks finished long ago. One with a checkout, an unfinished effect or an open pull request stays (its `reviewedSha` is what keeps that head from being reviewed again). */
  private async pruneTasks(): Promise<void> {
    const now = this.board.now();
    const unfinished = new Set([...this.board.store.effects.entries()].flatMap(([, e]) => (e.doneAt === undefined ? [e.taskKey] : [])));
    const old = (t: Task | undefined): t is Task =>
      t !== undefined && FINISHED_STAGES.includes(t.stage) && t.updatedAt < now - TASK_RETENTION_MS && t.workspace === undefined && !unfinished.has(t.key) && !this.attempts.live.has(t.key);
    let asks = 0;
    for (const task of this.board.all().filter(old)) {
      if (task.isPr) {
        // Still open a day ago or less: likely still so.
        if (now - (this.openPulls.get(task.key) ?? -Infinity) < DAY_MS || asks >= PRUNE_ASKS) continue;
        asks += 1;
        try {
          if ((await this.tracker.issue(task.repo, task.number))?.state === "open") {
            this.openPulls.set(task.key, now);
            continue;
          }
        } catch (error) {
          this.board.log("warn", `prune ${task.key}: ${String(error)}`);
          continue;
        }
      }
      await this.board.serial(async () => {
        if (old(this.board.store.tasks.get(task.key))) await this.board.store.tasks.delete(task.key);
      });
      this.openPulls.delete(task.key);
    }
  }

  /** Resolves when every attempt and checkout removal started so far has finished (tests, shutdown). */
  async idle(): Promise<void> {
    await this.attempts.idle();
    await this.board.settled();
  }

  // ── Views ────────────────────────────────────────────────────────────────

  /** Tasks that go on only when a person runs them again. */
  waitingForPerson(): string[] {
    return this.board.all().flatMap((t) => (t.stage === "blocked" ? [t.key] : []));
  }

  snapshot(): {
    paused: boolean;
    running: number;
    maxWorkers: number;
    /** What the panel shows about this deployment (no secrets). */
    config: { repos: string[]; trigger: string; botLogin: string; maxAttempts: number; pollIntervalMs: number; webhook: boolean };
    /** What each served repository asks to be watched, as its WORKFLOW.md last said (error: why it could not be read). */
    watch: Record<string, Watch & { error?: string }>;
    health: Engine["health"];
    tasks: (Task & { live?: { attempt: number; startedAt: number; lastEventAt: number; events: Live["events"] } })[];
    effects: { pending: number; failed: { id: string; taskKey: string; kind: EffectKind; error?: string }[] };
  } {
    const effects = [...this.board.store.effects.entries()].map(([, e]) => e);
    return {
      paused: this.paused,
      running: this.attempts.live.size,
      maxWorkers: this.board.config.maxWorkers,
      config: {
        repos: this.repositories.repos(),
        trigger: this.board.config.trigger,
        botLogin: this.board.config.botLogin,
        maxAttempts: this.board.config.maxAttempts,
        pollIntervalMs: this.board.config.pollIntervalMs,
        webhook: this.board.config.webhookPath !== "",
      },
      watch: this.repositories.watched(),
      health: { ...this.health },
      tasks: this.board.all()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((t) => {
          const live = this.attempts.live.get(t.key);
          return live === undefined ? t : { ...t, live: { attempt: live.attempt, startedAt: live.startedAt, lastEventAt: live.activity.lastAt, events: live.events.slice(-40) } };
        }),
      effects: {
        pending: effects.filter((e) => e.doneAt === undefined).length,
        failed: effects.filter((e) => e.doneAt !== undefined && e.error !== undefined).slice(-20).map((e) => ({ id: e.id, taskKey: e.taskKey, kind: e.kind, ...(e.error !== undefined && { error: e.error }) })),
      },
    };
  }

  task(key: string): Task | undefined {
    return this.board.store.tasks.get(key);
  }
}
