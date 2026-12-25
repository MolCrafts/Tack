/**
 * The Superagent engine: the only writer of tasks, triggers and effects.
 *
 *   intake(triggers)  dedupe → permission → attach to (or create) a task → queue work
 *   tick()            outbox → poll (when due) → reconcile (when due) → stall check → dispatch
 *   attempt(task)     workspace → WORKFLOW.md → hooks → worker turns → outcome → effects
 *
 * What it serves is told by the repositories, not configured here: with no
 * `repos` it serves every repository the GitHub App is installed on, and each
 * repository's WORKFLOW.md (`watch:`, on its default branch) says which events
 * it wants handled unasked. An attempt then works in one of three ways:
 * `work` (a request or a red branch: change, then the orchestrator commits, pushes and opens a pull request), `reply` (a
 * new issue: answer in a comment) or `review` (new commits on a pull request:
 * submit a review). The last two run read-only and run no repository hook,
 * since a fork's pull request may have changed them.
 *
 * Scheduling follows Symphony (bounded slots, failure backoff
 * `min(10 s·2^(n-1), cap)`, continuation turns on one session, stall
 * detection, reconcile against the tracker); state is durable, as in the DSH
 * superagent prototype, so a restart re-queues interrupted work with a note
 * and resumes its worker session.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { SuperagentConfig } from "../config.js";
import { isTransient, UnconfirmedWrite, type ChecksState, type IssueSnapshot, type Tracker } from "../tracker/types.js";
import type { WorkerDriver, WorkerEvent, WorkerSession } from "../worker/types.js";
import { loadWorkflow, NO_WATCH, parseResult, parseWorkflow, renderPrompt, REPLY_TEMPLATE, REVIEW_TEMPLATE, stripResult, type Watch, type Workflow, type WorkerResult } from "../workflow.js";
import { runHook, slug, type Workspaces } from "../workspace/workspaces.js";
import { ACTIVE_STAGES, attemptId, BOT_MARKER, failureBackoffMs, taskKey, type AttemptRecord, type Driver, type Effect, type EffectKind, type Task, type TaskOrigin, type TaskStage, type Trigger, type TriggerKind } from "./model.js";
import { ciForPrompt, type CiPromptEntry } from "./ci.js";
import type { Store } from "./store.js";
import type { AttemptLog, Recorder } from "../lab.js";
import { commandOf, judiciousGuidance, report } from "@tack/devkit";

export type Disposition = "stored" | "duplicate" | "filtered";
export type Log = (level: "info" | "warn" | "error", message: string) => void;

export interface EngineDeps {
  config: SuperagentConfig;
  store: Store;
  tracker: Tracker;
  workspaces: Workspaces;
  drivers: Partial<Record<Driver, WorkerDriver>>;
  /** Writes each attempt as a run execution in the repository's workspace (../lab.ts). */
  recorder?: Recorder;
  log?: Log;
  now?: () => number;
}

interface Live {
  abort: AbortController;
  attempt: number;
  driver: Driver;
  startedAt: number;
  lastEventAt: number;
  events: { at: number; type: string; text?: string }[];
}

const WORK_KINDS: readonly TriggerKind[] = ["mention", "labeled", "review", "checks_failed", "enqueue", "opened", "pushed", "branch_failed"];
const HUMAN_KINDS: readonly TriggerKind[] = ["mention", "labeled", "review", "enqueue"];
/** Without any CI result this long after a push, stop waiting on CI. */
const CI_GRACE_MS = 30 * 60_000;
/** Transient failures (GitHub 5xx, network) retried before they start counting as real ones. */
const MAX_TRANSIENT_RETRIES = 8;
/** How long after a push CI results are still awaited; slow CI may finish after the grace period. */
const CI_WATCH_MS = 6 * 60 * 60_000;
const MAX_EFFECT_TRIES = 8;
const TRIGGER_RETENTION_MS = 30 * 24 * 3600_000;
/** How long a finished task is kept, and how many a pass asks GitHub about (is its pull request still open?). */
const TASK_RETENTION_MS = 90 * 24 * 3600_000;
const PRUNE_ASKS = 20;
/** A poll that brought nothing writes its cursor only this often: every write rewrites the store, and trigger ids dedupe what a restart reads again. */
const CURSOR_SAVE_MS = 10 * 60_000;
const FINISHED_STAGES: readonly TaskStage[] = ["done", "failed", "cancelled"];
/** How often the App's installed repositories are listed again. */
const DISCOVERY_MS = 10 * 60_000;
/** Times the bot's own review sends its fix back for changes before the pull request waits for a person. */
const SELF_REVIEW_ROUNDS = 3;

/** Which Judicious skills each kind of attempt calls for (replies answer, they do not write code). */
const JUDICIOUS_USE: Record<Exclude<AttemptMode, "reply">, string> = {
  work: "Use reuse before you add a function, module, option or dependency. Before you report ready, run polish on your change and fix what it finds; reach for distill, consolidate or harden when the request is that kind of work.",
  review: "Review through critique and polish as well as for correctness: duplicated or misplaced code, a wrapper or option with no reason to exist, a swallowed error or a broken invariant is a finding like any other. Report what they find; their editing steps do not apply here, since you change no files.",
};
/** How often each repository's WORKFLOW.md is read again for its `watch:`. */
const WATCH_MS = 5 * 60_000;

/** How one attempt works: see the header. */
export type AttemptMode = "work" | "reply" | "review";

const ORIGIN_OF: Partial<Record<TriggerKind, TaskOrigin>> = { opened: "reply", pushed: "review", branch_failed: "ci" };

/** The way an attempt works, from the triggers it answers (or, with none, from what the task was started for). */
export function attemptMode(kinds: readonly TriggerKind[], origin: TaskOrigin | undefined): AttemptMode {
  if (kinds.length === 0) return origin === "reply" || origin === "review" ? origin : "work";
  if (kinds.every((k) => k === "pushed")) return "review";
  if (kinds.every((k) => k === "opened")) return "reply";
  return "work";
}

class Cancelled extends Error {}

export class Engine {
  readonly config: SuperagentConfig;
  private readonly store: Store;
  private readonly tracker: Tracker;
  private readonly workspaces: Workspaces;
  private readonly drivers: Partial<Record<Driver, WorkerDriver>>;
  private readonly recorder: Recorder | undefined;
  /** The live attempt's record, by task key. */
  private readonly records = new Map<string, AttemptLog>();
  private readonly log: Log;
  private readonly now: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly live = new Map<string, Live>();
  private readonly attempts = new Set<Promise<void>>();
  /** Checkouts being removed, by task key; the task does not run meanwhile. */
  private readonly removing = new Map<string, Promise<void>>();
  private readonly stopping = new AbortController();
  /** Each repository's polling cursor, and when it was last written to the store. */
  private readonly cursors = new Map<string, { value: string; savedAt: number }>();
  /** Finished tasks whose pull request was still open when last asked. */
  private readonly openPulls = new Map<string, number>();
  private lastPollAt = 0;
  private lastReconcileAt = 0;
  private lastPruneAt = 0;
  /** Repositories found through the App's installations (when `repos` is empty). */
  private discovered: { repos: string[]; at: number } | undefined;
  /** Each repository's `watch:`, as its WORKFLOW.md last said. */
  private readonly watches = new Map<string, { watch: Watch; at: number; error?: string }>();
  private ticking = false;
  private stopped = false;
  readonly health = { pollError: undefined as string | undefined, pollFailures: 0, lastPollAt: 0, tickError: undefined as string | undefined };

  constructor(deps: EngineDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.tracker = deps.tracker;
    this.workspaces = deps.workspaces;
    this.drivers = deps.drivers;
    this.recorder = deps.recorder;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
  }

  /** Start recording an attempt; a recorder failure is logged and never stops the work. */
  private beginRecord(task: Task, record: AttemptRecord): AttemptLog | undefined {
    try {
      const log = this.recorder?.begin(task, record);
      if (log !== undefined) this.records.set(task.key, log);
      return log;
    } catch (error) {
      this.log("warn", `${task.key}: cannot record the attempt: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private endRecord(key: string, outcome: NonNullable<AttemptRecord["outcome"]>, summary?: string, error?: string): void {
    const log = this.records.get(key);
    this.records.delete(key);
    log?.end(outcome, summary, error);
  }

  /** Serialize every read-modify-write of the store. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async save(task: Task): Promise<void> {
    task.updatedAt = this.now();
    if (task.history.length > 20) task.history = task.history.slice(-20);
    if (task.notes.length > 30) task.notes = task.notes.slice(-30);
    await this.store.tasks.put(task.key, task);
  }

  private update(key: string, mutate: (task: Task) => void | Promise<void>): Promise<Task | undefined> {
    return this.serial(async () => {
      const task = this.store.tasks.get(key);
      if (task === undefined) return undefined;
      const copy = structuredClone(task);
      await mutate(copy);
      await this.save(copy);
      return copy;
    });
  }

  private async addEffect(taskKey: string, kind: EffectKind, payload: Record<string, unknown>): Promise<void> {
    const global = this.store.global.get();
    global.effectSeq += 1;
    await this.store.global.set(global);
    const effect: Effect = { id: `${global.effectSeq}`, taskKey, seq: global.effectSeq, kind, payload, tries: 0, nextAt: this.now() };
    await this.store.effects.put(effect.id, effect);
  }

  private all(): Task[] {
    return [...this.store.tasks.entries()].map(([, task]) => task);
  }

  /** The repositories served: the configured ones, else every one the App is installed on. */
  repos(): string[] {
    return this.config.repos.length > 0 ? [...this.config.repos] : [...(this.discovered?.repos ?? [])];
  }

  private async discover(): Promise<void> {
    if (this.config.repos.length > 0 || this.tracker.repositories === undefined) return;
    if (this.discovered !== undefined && this.now() - this.discovered.at < DISCOVERY_MS) return;
    try {
      this.discovered = { repos: await this.tracker.repositories(), at: this.now() };
    } catch (error) {
      this.log("warn", `cannot list the repositories to serve: ${String(error)}`);
    }
  }

  /** What the repository asks to be watched; a WORKFLOW.md that does not parse keeps the last good answer. */
  private async watchOf(repo: string): Promise<Watch> {
    const known = this.watches.get(repo);
    if (known !== undefined && this.now() - known.at < WATCH_MS) return known.watch;
    try {
      const watch = parseWorkflow(await this.tracker.workflow(repo)).watch;
      this.watches.set(repo, { watch, at: this.now() });
      return watch;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log("warn", `${repo}: cannot read what to watch: ${message}`);
      this.watches.set(repo, { watch: known?.watch ?? NO_WATCH, at: this.now(), error: message });
      return known?.watch ?? NO_WATCH;
    }
  }

  get paused(): boolean {
    return this.store.global.get().paused;
  }

  /**
   * Restart recovery. Work that was running when the host stopped, or queued
   * for it, carries on (resumeOnStart) or is left blocked until someone runs it
   * again; an interrupted attempt is closed either way.
   */
  async start(): Promise<void> {
    await this.serial(async () => {
      // `paused: true` in the deployment is a switch that wins on every start; otherwise the last pause/resume stands.
      if (this.config.paused && !this.store.global.get().paused) await this.store.global.set({ ...this.store.global.get(), paused: true });
      for (const [, task] of this.store.tasks.entries()) {
        if (task.stage !== "running" && task.stage !== "queued") continue;
        const copy = structuredClone(task);
        const last = copy.history.at(-1);
        if (last && last.endedAt === undefined) Object.assign(last, { endedAt: this.now(), outcome: "interrupted", error: "host restarted" });
        if (this.config.resumeOnStart) {
          if (task.stage === "running") {
            copy.stage = "queued";
            copy.nextRunAt = this.now();
            copy.recoveryNote = "The orchestrator restarted while your previous attempt was running. Check the checkout (git status, git log) and continue from where it stands.";
          }
          this.log("info", `resumed ${copy.key} after restart`);
        } else {
          copy.stage = "blocked";
          delete copy.nextRunAt;
          copy.lastError = "Tack restarted and resumeOnStart is off: run it again to continue.";
          this.log("info", `left ${copy.key} blocked after restart (resumeOnStart is off)`);
        }
        await this.save(copy);
      }
    });
  }

  /** Stop dispatching and interrupt running workers; waits for them to wind down. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping.abort(new Error("host stopping"));
    for (const live of this.live.values()) live.abort.abort(new Error("host stopping"));
    await Promise.allSettled([...this.attempts]);
    await Promise.allSettled([...this.removing.values()]);
    await this.chain;
  }

  /**
   * The task an event on `number` belongs to: the task of that number, unless
   * it only reviews a pull request that an active fix owns (the fix opened it),
   * where the fix hears of its checks and requests.
   */
  private findTask(repo: string, number: number): Task | undefined {
    const direct = this.store.tasks.get(taskKey(repo, number));
    if (direct !== undefined && direct.origin !== "review") return direct;
    for (const [, task] of this.store.tasks.entries()) {
      if (task.repo === repo && task.prNumber === number && task.number !== number && ACTIVE_STAGES.includes(task.stage)) return task;
    }
    return direct;
  }

  async intake(triggers: readonly Trigger[]): Promise<Disposition[]> {
    const out: Disposition[] = [];
    for (const trigger of triggers) out.push(await this.intakeOne(trigger));
    return out;
  }

  private async intakeOne(trigger: Trigger): Promise<Disposition> {
    if (this.store.triggers.get(trigger.id) !== undefined) return "duplicate";
    if (!this.repos().includes(trigger.repo)) return "filtered";
    // Permission is checked outside the lock (a network call), then rechecked for dedupe inside.
    let allowed = true;
    if (trigger.kind === "mention" || trigger.kind === "labeled") {
      try {
        allowed = await this.tracker.canDirect(trigger.repo, trigger.actor);
      } catch (error) {
        this.log("warn", `permission check for ${trigger.actor} on ${trigger.repo} failed: ${String(error)}`);
        return "filtered"; // not recorded: a later poll retries it
      }
    }
    return this.serial(async () => {
      if (this.store.triggers.get(trigger.id) !== undefined) return "duplicate";
      await this.store.triggers.put(trigger.id, this.now());
      if (!allowed) {
        this.log("info", `ignored ${trigger.id}: @${trigger.actor} has no write access to ${trigger.repo}`);
        return "filtered";
      }
      // A new head is reviewed in the pull request's own task, apart from any fix that opened it.
      const existing = trigger.kind === "pushed" ? this.store.tasks.get(taskKey(trigger.repo, trigger.number)) : this.findTask(trigger.repo, trigger.number);
      switch (trigger.kind) {
        case "closed":
        case "merged": {
          if (existing === undefined || FINISHED_STAGES.includes(existing.stage)) return "filtered";
          await this.finishLocked(existing, trigger.kind === "merged" ? "done" : "cancelled", `${trigger.isPr ? "pull request" : "issue"} ${trigger.kind}`);
          return "stored";
        }
        case "checks_passed": {
          if (existing === undefined || existing.stage !== "waiting" || existing.pushedSha !== trigger.sha) return "filtered";
          const copy = structuredClone(existing);
          copy.ciSha = trigger.sha;
          if (copy.waitingOn === "ci") copy.waitingOn = "review";
          await this.save(copy);
          if (trigger.sha !== undefined && copy.approvedSha === trigger.sha && copy.mergeSha !== trigger.sha) await this.requestMerge(copy, trigger.sha);
          return "stored";
        }
        case "checks_failed":
          if (existing === undefined || existing.pushedSha !== trigger.sha || !ACTIVE_STAGES.includes(existing.stage)) return "filtered";
          break;
        case "review":
          if (existing === undefined || !ACTIVE_STAGES.includes(existing.stage) && existing.stage !== "blocked") return "filtered";
          break;
        case "opened":
          if (existing !== undefined) return "filtered";
          break;
        case "pushed":
          // A head already reviewed, or a pull request the bot is working on at someone's request.
          if (existing !== undefined && (existing.reviewedSha === trigger.sha || ((existing.origin ?? "request") !== "review" && ACTIVE_STAGES.includes(existing.stage)))) return "filtered";
          break;
        default:
          break;
      }
      if (!WORK_KINDS.includes(trigger.kind)) return "filtered";
      const task = existing !== undefined ? structuredClone(existing) : this.newTask(trigger);
      task.notes.push({ triggerId: trigger.id, kind: trigger.kind, actor: trigger.actor, ...(trigger.body !== undefined && { body: trigger.body }), at: trigger.receivedAt });
      task.pending.push(trigger.id);
      // Asked for work on an issue it only answered, or a pull request it only reviewed: from now on it is that work.
      if ((task.origin === "reply" || task.origin === "review") && trigger.kind !== "opened" && trigger.kind !== "pushed") task.origin = "request";
      if (trigger.kind === "checks_failed") task.ciSha = trigger.sha;
      if (trigger.kind === "branch_failed") task.brokenSha = trigger.sha;
      const override = /(^|\s)\/(codex|claude)\b/i.exec(trigger.body ?? "")?.[2]?.toLowerCase();
      if (override === "codex" || override === "claude") task.driver = override;
      if (HUMAN_KINDS.includes(trigger.kind)) {
        task.failures = 0;
        delete task.transientFailures;
      }
      if (task.stage !== "running") {
        task.stage = "queued";
        delete task.waitingOn;
        task.nextRunAt = this.now();
      }
      await this.save(task);
      if (trigger.commentId !== undefined && trigger.kind === "mention") {
        await this.addEffect(task.key, "react", { commentId: trigger.commentId, commentType: trigger.commentType ?? "issue", content: "eyes" });
      }
      this.log("info", `${trigger.id} → ${task.key} (${task.stage})`);
      return "stored";
    });
  }

  /**
   * A red watched branch. A fix already under way for that branch hears of the
   * newer red commit; otherwise an issue records the failure and becomes the
   * fix's task (its pull request closes it).
   */
  private async intakeRed(trigger: Trigger): Promise<Disposition> {
    if (this.store.triggers.get(trigger.id) !== undefined) return "duplicate";
    if (!this.repos().includes(trigger.repo) || trigger.branch === undefined || trigger.sha === undefined) return "filtered";
    const body = `${trigger.body ?? `CI failed on \`${trigger.branch}\`.`} Find the cause and fix it on this branch; the orchestrator commits the fix and opens a pull request into \`${trigger.branch}\`.`;
    const under = this.all().find((t) => t.repo === trigger.repo && t.origin === "ci" && t.base === trigger.branch && ACTIVE_STAGES.includes(t.stage));
    if (under !== undefined) return this.intakeOne({ ...trigger, number: under.number, body });
    const short = trigger.sha.slice(0, 7);
    const number = await this.tracker.writer.openIssue(trigger.repo, {
      title: `CI failed on ${trigger.branch} at ${short}`,
      body: `${trigger.body ?? ""}\n\n${trigger.url ?? ""}\n\nI am looking into it and will open a pull request with the fix.\n${BOT_MARKER}`,
    });
    this.log("info", `${trigger.repo}: ${trigger.branch} is red at ${short}; opened #${number} for the fix`);
    return this.intakeOne({ ...trigger, number, body });
  }

  private newTask(trigger: Trigger): Task {
    const now = this.now();
    return {
      key: taskKey(trigger.repo, trigger.number),
      repo: trigger.repo,
      number: trigger.number,
      isPr: trigger.isPr,
      title: "",
      ...(trigger.url !== undefined && trigger.kind !== "branch_failed" && { url: trigger.url }),
      stage: "queued",
      origin: ORIGIN_OF[trigger.kind] ?? "request",
      ...(trigger.kind === "branch_failed" && { base: trigger.branch! }),
      driver: this.config.defaultDriver,
      pending: [],
      notes: [],
      attempts: 0,
      failures: 0,
      history: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  // ── Control (panel, tools) ───────────────────────────────────────────────

  async setPaused(paused: boolean): Promise<void> {
    await this.serial(async () => this.store.global.set({ ...this.store.global.get(), paused }));
  }

  /** Run again: with nothing pending, the latest request is handled again (so a fix is redone as a fix, not answered as the issue). */
  async retry(key: string): Promise<Task | undefined> {
    return this.update(key, (task) => {
      if (task.stage === "running") return;
      const latest = task.notes[task.notes.length - 1];
      if (task.pending.length === 0 && latest !== undefined) task.pending = [latest.triggerId];
      task.stage = "queued";
      task.failures = 0;
      delete task.waitingOn;
      task.nextRunAt = this.now();
    });
  }

  async cancel(key: string): Promise<Task | undefined> {
    return this.serial(async () => {
      const task = this.store.tasks.get(key);
      if (task === undefined) return undefined;
      return this.finishLocked(task, "cancelled", "cancelled by the owner");
    });
  }

  async enqueue(spec: { repo: string; number: number; body: string; driver?: Driver }): Promise<Disposition> {
    return this.intakeOne({
      id: `enqueue:${randomUUID()}`,
      source: "manual",
      kind: "enqueue",
      repo: spec.repo,
      number: spec.number,
      isPr: false,
      actor: "owner",
      body: spec.driver !== undefined ? `${spec.body} /${spec.driver}` : spec.body,
      receivedAt: this.now(),
    });
  }

  /** Close out a task: stop its worker and drop the workspace. Caller holds the lock. */
  private async finishLocked(task: Task, stage: TaskStage, reason: string): Promise<Task> {
    const copy = structuredClone(task);
    this.live.get(copy.key)?.abort.abort(new Cancelled(reason));
    copy.stage = stage;
    delete copy.waitingOn;
    copy.pending = [];
    copy.summary = reason;
    await this.save(copy);
    this.dropWorkspace(copy.key);
    this.log("info", `${copy.key} → ${stage} (${reason})`);
    return copy;
  }

  /**
   * Remove a finished task's checkout, unless its worker is still running (the
   * attempt's end calls this again). Not awaited under the lock: before_remove
   * may take minutes. `workspace` stays on the task until the checkout is gone,
   * so a removal that was cut off is found again by `reconcile`.
   */
  private dropWorkspace(key: string): void {
    const task = this.store.tasks.get(key);
    if (task === undefined || !FINISHED_STAGES.includes(task.stage) || this.live.has(key) || this.removing.has(key)) return;
    const removal = this.removeWorkspace(task)
      .then(() => this.serial(async () => {
        const current = this.store.tasks.get(key);
        if (current?.workspace === undefined) return;
        const { workspace: _removed, ...rest } = structuredClone(current);
        await this.store.tasks.put(key, rest); // not `save`: a removal is no news of the task
      }))
      .catch((error: unknown) => this.log("warn", `remove workspace of ${key}: ${String(error)}`))
      .finally(() => this.removing.delete(key));
    this.removing.set(key, removal);
  }

  private async removeWorkspace(task: Task): Promise<void> {
    const path = this.workspaces.path(task.repo, task.number);
    if (!existsSync(path)) return;
    let hooks: Workflow["hooks"] | undefined;
    try {
      // Only the task's own branch is trusted: a review's checkout holds someone else's WORKFLOW.md.
      if (task.branch !== undefined && (await this.workspaces.branchOf(path)) === task.branch) hooks = loadWorkflow(path).hooks;
    } catch {
      hooks = undefined;
    }
    await this.workspaces.remove({ repo: task.repo, number: task.number, hooks, env: this.hookEnv(task), signal: this.stopping.signal });
  }

  private hookEnv(task: Task): Record<string, string> {
    return { SUPERAGENT_REPO: task.repo, SUPERAGENT_NUMBER: String(task.number), SUPERAGENT_BRANCH: task.branch ?? "", SUPERAGENT_TASK: task.key };
  }

  // ── The scheduler pass ───────────────────────────────────────────────────

  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      if (this.paused) return;
      await this.runEffects();
      const now = this.now();
      if (this.config.pollIntervalMs > 0 && now - this.lastPollAt >= this.config.pollIntervalMs) {
        this.lastPollAt = now;
        await this.poll();
      }
      if (now - this.lastReconcileAt >= this.config.reconcileMs) {
        this.lastReconcileAt = now;
        await this.reconcile();
      }
      if (now - this.lastPruneAt >= 3600_000) {
        this.lastPruneAt = now;
        await this.prune();
      }
      this.checkStalls();
      await this.dispatch();
      this.health.tickError = undefined;
    } catch (error) {
      this.health.tickError = String(error);
      this.log("error", `tick: ${String(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Still polling CI for the pushed sha: through the grace period and, for slow CI, after it. */
  private awaitsCi(task: Task): boolean {
    if (task.stage !== "waiting" || task.pushedSha === undefined || task.ciSha === task.pushedSha) return false;
    return task.waitingOn === "ci" || (task.waitingOn === "review" && this.now() - (task.history.at(-1)?.endedAt ?? task.updatedAt) < CI_WATCH_MS);
  }

  private async poll(): Promise<void> {
    await this.discover();
    for (const repo of this.repos()) {
      try {
        const watched = this.all()
          .filter((t) => t.repo === repo && ACTIVE_STAGES.includes(t.stage) && t.prNumber !== undefined)
          .map((t) => ({ number: t.number, prNumber: t.prNumber!, ...(this.awaitsCi(t) && { headSha: t.pushedSha! }) }));
        const known = this.cursors.get(repo);
        const since = known?.value ?? this.store.global.get().cursors[repo];
        const { triggers, cursor } = await this.tracker.poll(repo, since, watched, await this.watchOf(repo));
        let news = known === undefined;
        for (const trigger of triggers) if ((await (trigger.kind === "branch_failed" ? this.intakeRed(trigger) : this.intakeOne(trigger))) === "stored") news = true;
        const save = news || this.now() - known!.savedAt >= CURSOR_SAVE_MS;
        if (save) {
          await this.serial(async () => {
            const global = this.store.global.get();
            global.cursors[repo] = cursor;
            await this.store.global.set(global);
          });
        }
        this.cursors.set(repo, { value: cursor, savedAt: save ? this.now() : known!.savedAt });
        this.health.pollFailures = 0;
        this.health.pollError = undefined;
        this.health.lastPollAt = this.now();
      } catch (error) {
        this.health.pollFailures += 1;
        this.health.pollError = `${repo}: ${String(error)}`;
        this.log("warn", `poll ${repo}: ${String(error)}`);
      }
    }
  }

  /**
   * Symphony reconciliation: refresh every active task; stop the ones that ended
   * on GitHub. Polling watches active tasks only, so a blocked one that keeps a
   * checkout is asked about here too, or it would keep it for good.
   */
  private async reconcile(): Promise<void> {
    for (const task of this.all()) if (task.workspace !== undefined) this.dropWorkspace(task.key);
    const open = this.all().filter((t) => ACTIVE_STAGES.includes(t.stage) || (t.stage === "blocked" && t.workspace !== undefined));
    for (const task of open) {
      let issue: IssueSnapshot | undefined;
      let pr: IssueSnapshot | undefined;
      try {
        issue = await this.tracker.issue(task.repo, task.number);
        if (issue !== undefined && task.prNumber !== undefined && task.prNumber !== task.number) pr = await this.tracker.issue(task.repo, task.prNumber);
      } catch (error) {
        this.log("warn", `reconcile ${task.key}: ${String(error)}`); // keep workers running on refresh failure
        continue;
      }
      await this.serial(async () => {
        const current = this.store.tasks.get(task.key);
        if (current === undefined || FINISHED_STAGES.includes(current.stage)) return;
        if (issue === undefined) return void (await this.finishLocked(current, "cancelled", "issue no longer exists"));
        if (issue.state === "closed") return void (await this.finishLocked(current, issue.merged || pr?.merged ? "done" : issue.isPr ? "cancelled" : "done", issue.merged ? "merged" : "closed"));
        if (pr?.merged) return void (await this.finishLocked(current, "done", `pull request #${pr.number} merged`));
        if (current.stage === "blocked") return;
        const copy = structuredClone(current);
        copy.title = issue.title;
        copy.url = issue.url;
        if (pr?.state === "closed") {
          // Closed without merge: the next ready attempt opens a fresh pull request.
          delete copy.prNumber;
          if (copy.stage === "waiting") copy.waitingOn = "human";
        }
        if (copy.stage === "waiting" && copy.waitingOn === "ci" && this.now() - (copy.history.at(-1)?.endedAt ?? copy.updatedAt) > CI_GRACE_MS) copy.waitingOn = "review";
        await this.save(copy);
      });
      // An approved fix in a repository without CI has no checks event to wait for.
      await this.mergeIfReady(task.key);
    }
  }

  private async prune(): Promise<void> {
    await this.serial(async () => {
      const cutoff = this.now() - TRIGGER_RETENTION_MS;
      for (const [id, at] of [...this.store.triggers.entries()]) if (at < cutoff) await this.store.triggers.delete(id);
      for (const [id, effect] of [...this.store.effects.entries()]) if (effect.doneAt !== undefined && effect.doneAt < cutoff) await this.store.effects.delete(id);
    });
    await this.pruneTasks();
  }

  /** Drop tasks finished long ago. One with a checkout, an unfinished effect or an open pull request stays (a review's `reviewedSha` is what keeps that head from being reviewed again). */
  private async pruneTasks(): Promise<void> {
    const now = this.now();
    const unfinished = new Set([...this.store.effects.entries()].flatMap(([, e]) => (e.doneAt === undefined ? [e.taskKey] : [])));
    const old = (t: Task | undefined): t is Task =>
      t !== undefined && FINISHED_STAGES.includes(t.stage) && t.updatedAt < now - TASK_RETENTION_MS && t.workspace === undefined && !unfinished.has(t.key) && !this.live.has(t.key);
    let asks = 0;
    for (const task of this.all().filter(old)) {
      if (task.isPr || task.prNumber !== undefined) {
        // Still open a day ago or less: likely still so.
        if (now - (this.openPulls.get(task.key) ?? -Infinity) < 24 * 3600_000 || asks >= PRUNE_ASKS) continue;
        asks += 1;
        try {
          if ((await this.tracker.issue(task.repo, task.prNumber ?? task.number))?.state === "open") {
            this.openPulls.set(task.key, now);
            continue;
          }
        } catch (error) {
          this.log("warn", `prune ${task.key}: ${String(error)}`);
          continue;
        }
      }
      await this.serial(async () => {
        if (old(this.store.tasks.get(task.key))) await this.store.tasks.delete(task.key);
      });
      this.openPulls.delete(task.key);
    }
  }

  private checkStalls(): void {
    const now = this.now();
    for (const [key, live] of this.live) {
      if (now - live.lastEventAt > this.config.stallTimeoutMs) {
        this.log("warn", `${key}: no worker activity for ${Math.round((now - live.lastEventAt) / 1000)} s; interrupting`);
        live.abort.abort(new Error(`stalled: no worker activity for ${this.config.stallTimeoutMs} ms`));
      }
    }
  }

  private async dispatch(): Promise<void> {
    const slots = this.config.maxWorkers - this.live.size;
    if (slots <= 0 || this.stopped) return;
    const now = this.now();
    const due = this.all()
      .filter((t) => t.stage === "queued" && (t.nextRunAt ?? 0) <= now && !this.live.has(t.key) && !this.removing.has(t.key))
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || a.createdAt - b.createdAt)
      .slice(0, slots);
    for (const candidate of due) {
      const claimed = await this.update(candidate.key, (task) => {
        if (task.stage !== "queued" || this.removing.has(task.key)) return; // cancelled since it was picked
        task.stage = "running";
        task.attempts += 1;
        delete task.nextRunAt;
      });
      if (claimed === undefined || claimed.stage !== "running") continue;
      const live: Live = { abort: new AbortController(), attempt: claimed.attempts, driver: claimed.driver, startedAt: now, lastEventAt: now, events: [] };
      this.live.set(claimed.key, live);
      const running = this.attempt(claimed, live).finally(() => {
        this.live.delete(claimed.key);
        this.attempts.delete(running);
        this.dropWorkspace(claimed.key);
      });
      this.attempts.add(running);
    }
  }

  /** Resolves when every attempt and checkout removal started so far has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.attempts.size + this.removing.size > 0) await Promise.allSettled([...this.attempts, ...this.removing.values()]);
    await this.chain;
  }

  // ── One attempt ──────────────────────────────────────────────────────────

  private async attempt(task: Task, live: Live): Promise<void> {
    const record: AttemptRecord = { n: task.attempts, driver: task.driver, startedAt: this.now(), turns: 0 };
    const consumed: string[] = [];
    let session: WorkerSession | undefined;
    let rec: AttemptLog | undefined;
    const agent = attemptId(task, record.n);
    let calls = 0;
    const onEvent = (event: WorkerEvent): void => {
      live.lastEventAt = this.now();
      // Told when it is over, and not how it went.
      if (event.type === "command" || event.type === "file") report({ id: `${agent}/${++calls}`, agent, ...(event.type === "command" ? commandOf(event.text ?? "") : { kind: "file", name: "edit" }), outcome: "ok", ms: 0 });
      if (event.type === "usage" || event.type === "turn") return;
      rec?.log(`${event.type}${event.text !== undefined ? `: ${event.text.slice(0, 500)}` : ""}`);
      live.events.push({ at: live.lastEventAt, type: event.type, ...(event.text !== undefined && { text: event.text }) });
      if (live.events.length > 50) live.events.shift();
    };
    const signal = live.abort.signal;
    const checkAbort = (): void => {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
    };
    const said = { id: agent, kind: "agent", name: task.key, plugin: "superagent", step: "Work" } as const;
    try {
      report(said);
      await this.update(task.key, (t) => void t.history.push(record));
      rec = this.beginRecord(task, record);
      rec?.step("checkout", "running");
      const issue = await this.tracker.issue(task.repo, task.number);
      checkAbort();
      if (issue === undefined || issue.state === "closed") throw new Cancelled(issue === undefined ? "issue no longer exists" : "issue closed");
      const mode = attemptMode(task.pending.flatMap((id) => task.notes.find((n) => n.triggerId === id)?.kind ?? []), task.origin);
      const readOnly = mode !== "work";
      let branch: string;
      let base: string;
      if (mode === "review") {
        if (!issue.isPr) throw new Cancelled("only a pull request can be reviewed");
        // The pull request's head, wherever it lives (a fork too), on a local branch that is never pushed.
        branch = `${this.config.branchPrefix}-review/${issue.number}`;
        base = issue.baseRef!;
      } else if (mode === "reply") {
        base = await this.tracker.defaultBranch(task.repo);
        branch = base;
      } else if (issue.isPr) {
        if (issue.headPushable === false) return await this.endBlocked(task.key, record, "This pull request's branch lives in a fork I cannot push to. Please open an issue or a branch in this repository instead.");
        branch = issue.headRef!;
        base = issue.baseRef!;
      } else {
        base = task.base ?? (await this.tracker.defaultBranch(task.repo));
        branch = task.branch ?? `${this.config.branchPrefix}/${task.number}-${slug(issue.title)}`;
      }
      const env = this.hookEnv({ ...task, branch });
      const { path, created } = await this.workspaces.ensure({ repo: task.repo, number: task.number, branch, base, env, signal, ...(mode === "review" && { pull: issue.number }) });
      checkAbort();
      rec?.step("checkout", "completed", `${branch} (base ${base})`);
      // Read-only work trusts nothing in the checkout: no hooks, no worker settings, the built-in prompt.
      const workflow = readOnly ? parseWorkflow(undefined) : loadWorkflow(path);
      if (created && workflow.hooks.after_create) {
        try {
          await runHook("after_create", workflow.hooks.after_create, path, workflow.hooks.timeout_ms, env, true, signal);
        } catch (error) {
          await this.workspaces.remove({ repo: task.repo, number: task.number, hooks: undefined, env });
          throw error;
        }
      }
      const driverName: Driver = task.notes.some((n) => /(^|\s)\/(codex|claude)\b/i.test(n.body ?? "")) ? task.driver : workflow.driver ?? task.driver;
      record.driver = driverName;
      live.driver = driverName;
      const driver = this.drivers[driverName];
      if (driver === undefined) throw new Error(`worker driver ${driverName} is not available on this host`);

      const fresh = await this.update(task.key, (t) => {
        t.title = issue.title;
        t.url = issue.url;
        t.isPr = issue.isPr;
        if (!readOnly) {
          t.branch = branch;
          t.base = base;
        }
        t.workspace = path;
        t.driver = driverName;
        if (issue.isPr) t.prNumber = issue.number;
        consumed.push(...t.pending);
        t.pending = [];
      });
      if (fresh === undefined) throw new Cancelled("task removed");
      if (workflow.hooks.before_run) await runHook("before_run", workflow.hooks.before_run, path, workflow.hooks.timeout_ms, env, true, signal);
      checkAbort();

      const requestsOf = (ids: readonly string[]): { kind: string; actor: string; body: string }[] =>
        ids.flatMap((id) => {
          const note = fresh.notes.find((n) => n.triggerId === id) ?? this.store.tasks.get(task.key)?.notes.find((n) => n.triggerId === id);
          return note === undefined ? [] : [{ kind: note.kind, actor: note.actor, body: note.body ?? describeKind(note.kind, issue.isPr) }];
        });
      const { entries: ci, sha: ciSha } = readOnly ? { entries: [], sha: "" } : await this.ciContext(fresh, path);
      checkAbort();
      const template = mode === "review" ? REVIEW_TEMPLATE : mode === "reply" ? REPLY_TEMPLATE : workflow.template;
      const prompt = renderPrompt(template, {
        bot: this.config.botLogin,
        repo: task.repo,
        branch,
        base,
        attempt: record.n,
        note: fresh.recoveryNote ?? (fresh.lastError !== undefined && fresh.failures > 0 ? `The previous attempt failed: ${fresh.lastError}` : ""),
        issue: { number: issue.number, title: issue.title, body: issue.body, url: issue.url, is_pr: issue.isPr, labels: issue.labels, author: issue.author, comments: issue.comments.slice(-15) },
        requests: requestsOf(consumed),
        ci,
        ci_sha: ciSha,
      }) + (mode === "reply" ? "" : `\n\n${judiciousGuidance(JUDICIOUS_USE[mode])}`);

      rec?.step("worker", "running", driverName);
      // A review starts fresh every time: a session that already reviewed an earlier head repeats itself instead of reading the new one.
      const resume = mode !== "review" && fresh.session?.driver === driverName ? fresh.session.ref : undefined;
      session = await driver.open({
        cwd: path,
        ...(resume !== undefined && { resume }),
        ...((driverName === "claude" ? workflow.claude.model : workflow.model) !== undefined && { model: (driverName === "claude" ? workflow.claude.model : workflow.model)! }),
        env: { SUPERAGENT_TASK: task.key, SUPERAGENT_REPO: task.repo, SUPERAGENT_NUMBER: String(task.number) },
        signal,
        onEvent,
        codex: readOnly ? { sandbox: "read-only", networkAccess: false } : { ...workflow.codex, sandbox: workflow.codex.sandbox ?? this.config.codexSandbox },
      });
      const opened = session;
      await this.update(task.key, (t) => {
        t.session = { driver: driverName, ref: opened.ref };
        delete t.recoveryNote;
      });

      const maxTurns = workflow.maxTurns ?? this.config.maxTurns;
      let text = prompt;
      let result: WorkerResult | undefined;
      let answer = "";
      for (let turn = 1; turn <= maxTurns; turn++) {
        record.turns = turn;
        const outcome = await session.turn(text);
        rec?.log(`turn ${turn}: ${outcome.status}${outcome.error !== undefined ? ` (${outcome.error})` : ""}`);
        if (session.ref !== "" && session.ref !== opened.ref) await this.update(task.key, (t) => void (t.session = { driver: driverName, ref: session!.ref }));
        checkAbort();
        if (outcome.status !== "completed") throw new Error(outcome.error ?? `turn ${outcome.status}`);
        answer = outcome.answer ?? "";
        result = parseResult(answer);
        // New requests that arrived during the turn continue on the same session (Symphony continuation).
        const late = await this.takePending(task.key);
        if (late.length > 0) {
          consumed.push(...late);
          const lines = requestsOf(late).map((r) => `- [${r.kind}] @${r.actor}: ${r.body}`).join("\n");
          text = `New requests arrived while you were working:\n${lines}\n\nHandle them too, then end with the result block again.`;
          result = undefined;
          continue;
        }
        if (result !== undefined) break;
        text = "Continue the task. When it is done (or you need a person), end your final message with the <tack-result>{…}</tack-result> block described earlier.";
      }
      if (workflow.hooks.after_run) await runHook("after_run", workflow.hooks.after_run, path, workflow.hooks.timeout_ms, env, false, signal).catch(() => undefined);
      if (result === undefined) throw new Error(`no result block after ${maxTurns} turns`);
      rec?.step("worker", "completed", `${record.turns} turn(s)`);
      if (readOnly) await this.finishReadOnly(task.key, record, result, answer, mode, issue.headSha);
      else await this.finishAttempt(task.key, record, result, answer, path);
    } catch (error) {
      await this.failAttempt(task.key, record, consumed, error);
    } finally {
      await session?.close().catch(() => undefined);
      report({ ...said, outcome: signal.aborted ? "cancelled" : record.outcome === undefined || record.outcome === "failed" ? "failed" : "ok" });
    }
  }

  private async takePending(key: string): Promise<string[]> {
    let taken: string[] = [];
    await this.update(key, (t) => {
      taken = t.pending;
      t.pending = [];
    });
    return taken;
  }

  private async finishAttempt(key: string, record: AttemptRecord, result: WorkerResult, answer: string, path: string): Promise<void> {
    record.endedAt = this.now();
    record.outcome = result.status;
    record.summary = result.summary;
    const current = this.store.tasks.get(key);
    if (current === undefined) return;
    let pushed = false;
    if (result.status === "ready") {
      const remoteRef = (await this.workspaces.hasBranch(current.repo, current.branch!)) ? `origin/${current.branch}` : `origin/${current.base}`;
      const head = await this.workspaces.settle(path, result.title ?? `${current.isPr ? "Address review" : "Resolve"} #${current.number}`);
      pushed = head !== current.pushedSha && (await this.workspaces.ahead(path, remoteRef)) > 0;
    }
    await this.serial(async () => {
      const task = this.store.tasks.get(key);
      if (task === undefined || task.stage !== "running") return;
      const copy = structuredClone(task);
      Object.assign(copy.history.find((h) => h.n === record.n && h.startedAt === record.startedAt) ?? {}, record);
      copy.failures = 0;
      delete copy.transientFailures;
      delete copy.lastError;
      copy.summary = result.summary;
      const footer = `\n\n<sub>${this.config.botLogin} · ${record.driver} · attempt ${record.n}</sub>`;
      if (result.status === "ready" && pushed) {
        await this.addEffect(key, "push", {});
        const opensPr = !copy.isPr && copy.prNumber === undefined;
        if (opensPr) {
          const title = result.title ?? (copy.title !== "" ? copy.title : `Resolve #${copy.number}`);
          await this.addEffect(key, "pull_request", { title, body: `${result.summary}\n\nCloses #${copy.number}` });
        }
        const where = copy.isPr ? "Pushed to this pull request." : opensPr ? "Pull request: {{pr}}" : "Pushed to {{pr}}.";
        await this.addEffect(key, "comment", { body: `${result.summary}\n\n${where}${footer}` });
        copy.stage = "waiting";
        copy.waitingOn = "ci";
      } else if (result.status === "ready") {
        await this.addEffect(key, "comment", { body: `${stripResult(answer) || result.summary}${footer}` });
        copy.stage = "waiting";
        copy.waitingOn = "human";
      } else if (result.status === "waiting") {
        await this.addEffect(key, "comment", { body: `${stripResult(answer) || result.summary}${footer}` });
        copy.stage = "waiting";
        copy.waitingOn = "human";
      } else {
        await this.addEffect(key, "comment", { body: `I am blocked: ${result.summary}${footer}` });
        copy.stage = "blocked";
      }
      if (copy.pending.length > 0 && copy.stage !== "blocked") {
        copy.stage = "queued";
        delete copy.waitingOn;
        copy.nextRunAt = this.now();
      }
      await this.save(copy);
      this.log("info", `${key} attempt ${record.n}: ${result.status}${pushed ? " (push queued)" : ""}`);
    });
    this.records.get(key)?.step("result", "completed", `${result.status}${pushed ? ", push queued" : ""}`);
    this.endRecord(key, result.status, result.summary);
  }

  /** A reply is posted as a comment, a review as a pull request review; either way the task is done until asked again. */
  private async finishReadOnly(key: string, record: AttemptRecord, result: WorkerResult, answer: string, mode: AttemptMode, headSha: string | undefined): Promise<void> {
    record.endedAt = this.now();
    record.outcome = result.status;
    record.summary = result.summary;
    await this.serial(async () => {
      const task = this.store.tasks.get(key);
      if (task === undefined || task.stage !== "running") return;
      const copy = structuredClone(task);
      Object.assign(copy.history.find((h) => h.n === record.n && h.startedAt === record.startedAt) ?? {}, record);
      copy.failures = 0;
      delete copy.transientFailures;
      delete copy.lastError;
      copy.summary = result.summary;
      const body = `${stripResult(answer) || result.summary}\n\n<sub>${this.config.botLogin} · ${record.driver}${mode === "review" && headSha !== undefined ? ` · reviewed ${headSha.slice(0, 7)}` : ""}</sub>`;
      if (mode === "review") {
        await this.addEffect(key, "review", { body, ...(headSha !== undefined && { commitId: headSha }) });
        if (headSha !== undefined) copy.reviewedSha = headSha;
      } else {
        await this.addEffect(key, "comment", { body });
      }
      copy.stage = "done";
      if (copy.pending.length > 0) {
        copy.stage = "queued";
        copy.nextRunAt = this.now();
      }
      await this.save(copy);
      this.log("info", `${key} attempt ${record.n}: ${mode} ${result.status}`);
    });
    this.records.get(key)?.step("result", "completed", `${mode} posted`);
    this.endRecord(key, result.status, result.summary);
    if (mode === "review" && headSha !== undefined) {
      if (result.changes === true) await this.selfReview(key, stripResult(answer) || result.summary, headSha);
      else if (result.changes === false) await this.approve(key, headSha);
    }
  }

  /** A clean independent review of the head a fix pushed: the fix may be merged once its CI allows. */
  private async approve(reviewKey: string, headSha: string): Promise<void> {
    const review = this.store.tasks.get(reviewKey);
    if (review === undefined) return;
    const owner = this.findTask(review.repo, review.number);
    if (owner === undefined || owner.key === reviewKey || owner.pushedSha !== headSha) return;
    await this.update(owner.key, (t) => void (t.approvedSha = headSha));
    await this.mergeIfReady(owner.key);
  }

  /**
   * Merge a fix's pull request when an independent review approved its pushed
   * head and that head's CI passed, or the repository runs none. A failing or
   * running CI waits: a failure comes back to the fix as usual.
   */
  private async mergeIfReady(key: string): Promise<void> {
    const task = this.store.tasks.get(key);
    const sha = task?.pushedSha;
    if (task === undefined || sha === undefined || task.prNumber === undefined || task.stage !== "waiting" || task.approvedSha !== sha || task.mergeSha === sha) return;
    const ci = task.ciSha === sha ? "success" : await this.tracker.checks(task.repo, sha);
    if (ci !== "success" && ci !== "none") return;
    await this.serial(async () => {
      const current = this.store.tasks.get(key);
      if (current === undefined || current.stage !== "waiting" || current.pushedSha !== sha || current.approvedSha !== sha || current.mergeSha === sha) return;
      await this.requestMerge(current, sha);
    });
  }

  /** Ask for the merge of `sha` (inside the lock). */
  private async requestMerge(task: Task, sha: string): Promise<void> {
    const copy = structuredClone(task);
    copy.mergeSha = sha;
    await this.save(copy);
    // The squash commit takes the pull request's title (its review task's), not the issue's.
    const pr = task.prNumber === undefined ? undefined : this.store.tasks.get(taskKey(task.repo, task.prNumber));
    const title = pr !== undefined && pr.title !== "" ? pr.title : copy.title !== "" ? copy.title : `Resolve #${copy.number}`;
    await this.addEffect(task.key, "merge", { sha, title });
    this.log("info", `${task.key}: merging #${task.prNumber} at ${sha.slice(0, 7)} (reviewed, CI clear)`);
  }

  /**
   * A review asking for changes on a pull request the bot's own fix opened goes
   * back to that fix as a request, so nobody has to read it to get it acted
   * on; the fix's next push is reviewed again. Bounded by SELF_REVIEW_ROUNDS,
   * after which the pull request waits for a person.
   */
  private async selfReview(reviewKey: string, body: string, headSha: string): Promise<void> {
    const review = this.store.tasks.get(reviewKey);
    if (review === undefined) return;
    const owner = this.findTask(review.repo, review.number);
    if (owner === undefined || owner.key === reviewKey) return;
    const rounds = owner.notes.filter((n) => n.triggerId.startsWith("self-review:")).length;
    if (rounds >= SELF_REVIEW_ROUNDS) {
      this.log("info", `${owner.key}: ${rounds} review rounds done; the pull request waits for a person`);
      return;
    }
    await this.intake([{ id: `self-review:${review.number}:${headSha}`, source: "poll", kind: "review", repo: review.repo, number: review.number, isPr: true, actor: this.config.botLogin, body, receivedAt: this.now() }]);
  }

  private async endBlocked(key: string, record: AttemptRecord, message: string): Promise<void> {
    record.endedAt = this.now();
    record.outcome = "blocked";
    record.summary = message;
    await this.serial(async () => {
      const task = this.store.tasks.get(key);
      if (task === undefined) return;
      const copy = structuredClone(task);
      Object.assign(copy.history.at(-1) ?? {}, record);
      copy.stage = "blocked";
      copy.summary = message;
      await this.addEffect(key, "comment", { body: message });
      await this.save(copy);
    });
    this.endRecord(key, "blocked", message);
  }

  /**
   * Failed checks, with logs saved in the checkout: on the commit last pushed
   * for this task, else (a red branch not yet fixed) on the red commit.
   */
  private async ciContext(task: Task, checkout: string): Promise<{ entries: CiPromptEntry[]; sha: string }> {
    const sha = task.pushedSha !== undefined && task.prNumber !== undefined ? task.pushedSha : task.brokenSha;
    if (sha === undefined) return { entries: [], sha: "" };
    try {
      const entries = ciForPrompt(await this.tracker.ciFailures(task.repo, sha), checkout);
      return { entries, sha: entries.length > 0 ? sha : "" };
    } catch (error) {
      this.log("warn", `${task.key}: cannot read CI results for ${sha}: ${error instanceof Error ? error.message : String(error)}`);
      return { entries: [], sha: "" };
    }
  }

  private async failAttempt(key: string, record: AttemptRecord, consumed: string[], error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    record.endedAt = this.now();
    record.error = message;
    record.outcome = message.startsWith("stalled") ? "stalled" : error instanceof Cancelled ? "interrupted" : "failed";
    this.endRecord(key, this.stopped ? "interrupted" : record.outcome, undefined, message);
    await this.serial(async () => {
      const task = this.store.tasks.get(key);
      if (task === undefined) return;
      const copy = structuredClone(task);
      Object.assign(copy.history.find((h) => h.n === record.n && h.startedAt === record.startedAt) ?? {}, record);
      if (copy.stage !== "running") {
        // Cancelled, closed or merged meanwhile: the stage already says why.
        await this.save(copy);
        return;
      }
      if (error instanceof Cancelled || this.stopped) {
        copy.pending = [...consumed, ...copy.pending];
        copy.stage = this.stopped ? "running" : "cancelled"; // running → recovered on next start
        await this.save(copy);
        return;
      }
      copy.pending = [...consumed, ...copy.pending];
      copy.lastError = message;
      // A GitHub outage or network blip says nothing about the task: back off, but do not spend an attempt on it.
      const transient = isTransient(error) && (copy.transientFailures ?? 0) < MAX_TRANSIENT_RETRIES;
      if (transient) copy.transientFailures = (copy.transientFailures ?? 0) + 1;
      else copy.failures += 1;
      if (transient) {
        copy.stage = "queued";
        copy.nextRunAt = this.now() + failureBackoffMs(copy.transientFailures!, this.config.maxRetryBackoffMs);
      } else if (copy.failures >= this.config.maxAttempts) {
        copy.stage = "blocked";
        await this.addEffect(key, "comment", { body: `I could not finish this after ${copy.failures} attempts. Last error:\n\n\`\`\`\n${message.slice(0, 1500)}\n\`\`\`\n\nMention me again to retry.` });
      } else {
        copy.stage = "queued";
        copy.nextRunAt = this.now() + failureBackoffMs(copy.failures, this.config.maxRetryBackoffMs);
      }
      await this.save(copy);
      this.log("warn", `${key} attempt ${record.n} failed (${copy.failures}/${this.config.maxAttempts}): ${message}`);
    });
  }

  // ── Outbox ───────────────────────────────────────────────────────────────

  private async runEffects(): Promise<void> {
    const now = this.now();
    const open = [...this.store.effects.entries()].map(([, e]) => e).filter((e) => e.doneAt === undefined).sort((a, b) => a.seq - b.seq);
    const blockedTasks = new Set<string>();
    for (const effect of open) {
      if (blockedTasks.has(effect.taskKey)) continue;
      blockedTasks.add(effect.taskKey); // one effect per task per pass, in order
      if (effect.nextAt > now) continue;
      const task = this.store.tasks.get(effect.taskKey);
      try {
        if (task === undefined) throw new Error("task is gone");
        await this.perform(effect, task);
        await this.serial(async () => this.store.effects.put(effect.id, { ...effect, doneAt: this.now(), tries: effect.tries + 1 }));
        blockedTasks.delete(effect.taskKey);
      } catch (error) {
        const tries = effect.tries + 1;
        const dead = error instanceof UnconfirmedWrite || tries >= MAX_EFFECT_TRIES || task === undefined;
        const message = String(error instanceof Error ? error.message : error);
        this.log("warn", `effect ${effect.kind} for ${effect.taskKey} failed (try ${tries}): ${message}`);
        await this.serial(async () => {
          await this.store.effects.put(effect.id, { ...effect, tries, error: message, nextAt: now + Math.min(5_000 * 2 ** tries, 300_000), ...(dead && { doneAt: this.now() }) });
          if (dead && task !== undefined) {
            // Later effects of this task depend on this one (a PR needs its push): drop them and hand over.
            for (const [id, later] of [...this.store.effects.entries()]) {
              if (later.taskKey === effect.taskKey && later.doneAt === undefined && later.seq > effect.seq) await this.store.effects.put(id, { ...later, doneAt: this.now(), error: "skipped: an earlier effect failed" });
            }
            const current = this.store.tasks.get(task.key);
            if (current !== undefined && current.stage !== "running") await this.save({ ...structuredClone(current), stage: "blocked", lastError: `${effect.kind}: ${message}` });
          }
        });
      }
    }
  }

  private async perform(effect: Effect, task: Task): Promise<void> {
    const p = effect.payload;
    switch (effect.kind) {
      case "react":
        return this.tracker.writer.react(task.repo, p.commentId as number, p.commentType as "issue" | "review", p.content as "eyes");
      case "comment": {
        const body = `${String(p.body).replace("{{pr}}", task.prNumber !== undefined ? `#${task.prNumber}` : "(not opened)")}\n${BOT_MARKER}`;
        return this.tracker.writer.comment(task.repo, task.number, body);
      }
      case "push": {
        if (task.workspace === undefined || task.branch === undefined) throw new Error("no workspace to push");
        const sha = await this.workspaces.push({ repo: task.repo, path: task.workspace, branch: task.branch });
        await this.update(task.key, (t) => void (t.pushedSha = sha));
        return;
      }
      case "review":
        await this.tracker.writer.review(task.repo, task.number, { body: `${String(p.body)}\n${BOT_MARKER}`, ...(typeof p.commitId === "string" && { commitId: p.commitId }) });
        return;
      case "merge":
        if (task.prNumber === undefined) throw new Error("no pull request to merge");
        return this.tracker.writer.merge(task.repo, task.prNumber, { sha: String(p.sha), title: String(p.title) });
      case "pull_request": {
        if (task.branch === undefined || task.base === undefined) throw new Error("no branch for a pull request");
        const number = await this.tracker.writer.pullRequest(task.repo, { head: task.branch, base: task.base, title: String(p.title), body: `${String(p.body)}\n${BOT_MARKER}` });
        await this.update(task.key, (t) => void (t.prNumber = number));
        return;
      }
    }
  }

  /** Tasks that wait for a person's answer. */
  waitingForPerson(): string[] {
    return this.all().flatMap((t) => (t.stage === "waiting" && t.waitingOn === "human" ? [t.key] : []));
  }

  // ── Views ────────────────────────────────────────────────────────────────

  snapshot(): {
    paused: boolean;
    running: number;
    maxWorkers: number;
    /** What the panel shows about this deployment (no secrets). */
    config: { repos: string[]; trigger: string; label: string; botLogin: string; defaultDriver: Driver; maxAttempts: number; pollIntervalMs: number; webhook: boolean };
    /** What each served repository asks to be watched, as its WORKFLOW.md last said (error: why it could not be read). */
    watch: Record<string, Watch & { error?: string }>;
    health: Engine["health"];
    tasks: (Task & { live?: { attempt: number; driver: Driver; startedAt: number; lastEventAt: number; events: Live["events"] } })[];
    effects: { pending: number; failed: { id: string; taskKey: string; kind: EffectKind; error?: string }[] };
  } {
    const effects = [...this.store.effects.entries()].map(([, e]) => e);
    return {
      paused: this.paused,
      running: this.live.size,
      maxWorkers: this.config.maxWorkers,
      config: {
        repos: this.repos(),
        trigger: this.config.trigger,
        label: this.config.label,
        botLogin: this.config.botLogin,
        defaultDriver: this.config.defaultDriver,
        maxAttempts: this.config.maxAttempts,
        pollIntervalMs: this.config.pollIntervalMs,
        webhook: this.config.webhookPath !== "",
      },
      watch: Object.fromEntries(this.repos().map((repo) => {
        const known = this.watches.get(repo);
        return [repo, { ...(known?.watch ?? NO_WATCH), ...(known?.error !== undefined && { error: known.error }) }];
      })),
      health: { ...this.health },
      tasks: this.all()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((t) => {
          const live = this.live.get(t.key);
          return live === undefined ? t : { ...t, live: { attempt: live.attempt, driver: live.driver, startedAt: live.startedAt, lastEventAt: live.lastEventAt, events: live.events.slice(-40) } };
        }),
      effects: {
        pending: effects.filter((e) => e.doneAt === undefined).length,
        failed: effects.filter((e) => e.doneAt !== undefined && e.error !== undefined).slice(-20).map((e) => ({ id: e.id, taskKey: e.taskKey, kind: e.kind, ...(e.error !== undefined && { error: e.error }) })),
      },
    };
  }

  task(key: string): Task | undefined {
    return this.store.tasks.get(key);
  }
}

function describeKind(kind: TriggerKind, isPr = false): string {
  switch (kind) {
    case "labeled":
      // A labeled pull request is a handoff (e.g. from the autodev workflow): its work is done, keep it mergeable.
      return isPr
        ? "This pull request was handed to you. Keep it mergeable: make its CI pass, answer review feedback, and resolve conflicts with the base branch. Do not widen its scope."
        : "The issue was labeled for you: resolve it.";
    case "checks_failed":
      return "CI failed on your last push. Find the failing checks (run the test suite locally), and fix them.";
    case "review":
      return "Review feedback arrived on the pull request: address it.";
    case "opened":
      return "A new issue was opened: answer it.";
    case "pushed":
      return "New commits arrived on this pull request: review them.";
    default:
      return "";
  }
}

export type { ChecksState };
