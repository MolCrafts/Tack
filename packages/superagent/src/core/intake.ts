/**
 * Events in: dedupe, who may ask for what, and the task each one belongs to.
 * Nothing is lost to an outage: an event GitHub has to be asked about first is
 * kept until it answers.
 */
import { randomUUID } from "node:crypto";
import type { ChecksState, Tracker } from "../tracker/types.js";
import { type Board, FINISHED_STAGES } from "./board.js";
import type { Merges } from "./merges.js";
import { ACTIVE_STAGES, failureBackoffMs, namedDriver, taskKey, type Driver, type Task, type TaskOrigin, type TaskStage, type Trigger, type TriggerKind } from "./model.js";
import type { Repositories } from "./repositories.js";
import type { Deferred } from "./store.js";

/** `deferred`: GitHub could not say whether the sender may direct the bot; kept, and asked again. */
export type Disposition = "stored" | "duplicate" | "filtered" | "deferred";

const WORK_KINDS: readonly TriggerKind[] = ["mention", "labeled", "review", "checks_failed", "enqueue", "opened", "pushed", "branch_failed"];
/** What a person asks for: it needs write access, and it may name the worker (`/codex`, `/claude`). */
const HUMAN_KINDS: readonly TriggerKind[] = ["mention", "labeled", "review", "enqueue"];
const DAY_MS = 24 * 3600_000;
/** Events whose sender could not be checked: how many are kept, and for how long. */
const MAX_DEFERRED = 500;
const DEFER_LIMIT_MS = 7 * DAY_MS;
/** Times the bot's own review sends its fix back for changes before the pull request waits for a person. */
const SELF_REVIEW_ROUNDS = 3;

const ORIGIN_OF: Partial<Record<TriggerKind, TaskOrigin>> = { opened: "reply", pushed: "review", branch_failed: "ci" };

export class Intake {
  constructor(
    private readonly board: Board,
    private readonly tracker: Tracker,
    private readonly repositories: Repositories,
    private readonly merges: Merges,
    /** Closes out a task; called with the lock held. */
    private readonly finish: (task: Task, stage: TaskStage, reason: string) => Promise<Task>,
  ) {}

  /** Events from outside: GitHub's webhook and polling. */
  async intake(triggers: readonly Trigger[]): Promise<Disposition[]> {
    const out: Disposition[] = [];
    for (const trigger of triggers) out.push(await this.receive(trigger));
    return out;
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
      receivedAt: this.board.now(),
    }, true);
  }

  /** One event from outside. When GitHub does not answer what has to be asked first, the event is kept and asked about again. */
  async receive(trigger: Trigger): Promise<Disposition> {
    if (!this.repositories.repos().includes(trigger.repo)) return "filtered";
    try {
      if (trigger.kind === "branch_failed") return await this.intakeRed(trigger);
      if (trigger.kind === "checks_passed" || trigger.kind === "checks_failed") return await this.intakeChecks(trigger);
      return await this.intakeOne(await this.identify(trigger));
    } catch (error) {
      this.board.log("warn", `${trigger.id} on ${trigger.repo} has to wait: ${error instanceof Error ? error.message : String(error)}`);
      await this.defer(trigger);
      return "deferred";
    }
  }

  private async defer(trigger: Trigger): Promise<void> {
    await this.board.serial(async () => {
      const global = this.board.store.global.get();
      const same = (d: Deferred): boolean => d.trigger.id === trigger.id && d.trigger.repo === trigger.repo;
      const known = global.deferred?.find(same);
      const tries = (known?.tries ?? 0) + 1;
      const entry: Deferred = { trigger, since: known?.since ?? this.board.now(), tries, nextAt: this.board.now() + failureBackoffMs(tries, this.board.config.maxRetryBackoffMs) };
      await this.board.store.global.set({ ...global, deferred: [...(global.deferred ?? []).filter((d) => !same(d)), entry].slice(-MAX_DEFERRED) });
    });
  }

  async retryDeferred(): Promise<void> {
    for (const { trigger, since } of (this.board.store.global.get().deferred ?? []).filter((d) => d.nextAt <= this.board.now())) {
      if (this.board.stopped) return;
      const expired = this.board.now() - since > DEFER_LIMIT_MS;
      if (expired) this.board.log("error", `gave up on ${trigger.id} on ${trigger.repo}: GitHub did not answer about it for ${DEFER_LIMIT_MS / DAY_MS} days`);
      else if ((await this.receive(trigger)) === "deferred") continue;
      await this.board.serial(async () => {
        const global = this.board.store.global.get();
        await this.board.store.global.set({ ...global, deferred: (global.deferred ?? []).filter((d) => d.trigger.id !== trigger.id || d.trigger.repo !== trigger.repo) });
      });
    }
  }

  /** A webhook does not say which labelling it reports, and polling does: both get the id, and the actor, of the label's own event. */
  private async identify(trigger: Trigger): Promise<Trigger> {
    if (trigger.kind !== "labeled" || trigger.source !== "webhook") return trigger;
    const label = await this.tracker.labelEvent(trigger.repo, trigger.number);
    return label === undefined ? trigger : { ...trigger, id: `labeled:${trigger.number}:${label.id}`, actor: label.actor, at: label.at };
  }

  /**
   * Whether an event was taken before. One that GitHub still reports is
   * remembered from now on, so it does not come back as news after the
   * retention. Older versions stored ids without the repository, and labels
   * without their event: such a label covers what was put on before it.
   */
  private async seen(trigger: Trigger): Promise<boolean> {
    const key = `${trigger.repo} ${trigger.id}`;
    const at = this.board.store.triggers.get(key);
    const label = trigger.kind === "labeled" && trigger.at !== undefined ? this.board.store.triggers.get(`labeled:${trigger.number}`) : undefined;
    const known = at !== undefined || this.board.store.triggers.get(trigger.id) !== undefined || (label !== undefined && trigger.at! <= label);
    if (known && (at === undefined || this.board.now() - at > DAY_MS)) await this.board.store.triggers.put(key, this.board.now());
    return known;
  }

  /**
   * A result of one check suite (webhook) or of the whole commit (polling).
   * A suite says nothing of the others, so it only makes the engine ask for
   * the commit; until that is settled the event is not used up.
   */
  private async intakeChecks(trigger: Trigger): Promise<Disposition> {
    const { sha } = trigger;
    const task = this.board.findTask(trigger.repo, trigger.number);
    if (sha === undefined || task === undefined || task.pushedSha !== sha || !ACTIVE_STAGES.includes(task.stage)) return "filtered";
    const polled = trigger.source === "poll";
    const state = polled ? (trigger.kind === "checks_failed" ? "failure" : "success") : await this.tracker.checks(trigger.repo, sha);
    if (state !== "failure" && state !== "success") return "filtered";
    const news = task.ci?.sha !== sha || task.ci.state !== state;
    if (news) await this.recordCi(task.key, sha, state);
    if (state === "failure") return this.intakeOne({ ...trigger, kind: "checks_failed", id: polled ? trigger.id : `checks:${trigger.number}:${sha}:failure` });
    await this.merges.mergeIfReady(task.key);
    return news ? "stored" : "duplicate";
  }

  private async recordCi(key: string, sha: string, state: ChecksState): Promise<void> {
    await this.board.update(key, (t) => {
      if (t.pushedSha !== sha) return;
      t.ci = { sha, state };
      delete t.ciSha;
      if (state === "success" && t.stage === "waiting" && t.waitingOn === "ci") t.waitingOn = "review";
    });
  }

  /**
   * Take one event. `own` marks what the engine itself (or the owner, through
   * the panel) asks for: only a caller in here can say so, nothing in the event
   * can. Everyone else's request needs write access to the repository.
   */
  async intakeOne(trigger: Trigger, own = false): Promise<Disposition> {
    if (!this.repositories.repos().includes(trigger.repo)) return "filtered";
    if (await this.seen(trigger)) return "duplicate";
    const asks = HUMAN_KINDS.includes(trigger.kind);
    if (trigger.kind === "review" && !this.wantsReview(this.board.findTask(trigger.repo, trigger.number))) return "filtered";
    // Permission is checked outside the lock (a network call), then rechecked for dedupe inside.
    const allowed = own || !asks || (await this.tracker.canDirect(trigger.repo, trigger.actor));
    return this.board.serial(async () => {
      if (await this.seen(trigger)) return "duplicate";
      await this.board.store.triggers.put(`${trigger.repo} ${trigger.id}`, this.board.now());
      if (!allowed) {
        this.board.log("info", `ignored ${trigger.id}: @${trigger.actor} has no write access to ${trigger.repo}`);
        return "filtered";
      }
      // A new head is reviewed in the pull request's own task, apart from any fix that opened it.
      const existing = trigger.kind === "pushed" ? this.board.store.tasks.get(taskKey(trigger.repo, trigger.number)) : this.board.findTask(trigger.repo, trigger.number);
      switch (trigger.kind) {
        case "closed":
        case "merged": {
          if (existing === undefined || FINISHED_STAGES.includes(existing.stage)) return "filtered";
          await this.finish(existing, trigger.kind === "merged" ? "done" : "cancelled", `${trigger.isPr ? "pull request" : "issue"} ${trigger.kind}`);
          return "stored";
        }
        case "checks_failed":
          if (existing === undefined || existing.pushedSha !== trigger.sha || !ACTIVE_STAGES.includes(existing.stage)) return "filtered";
          break;
        case "review":
          if (!this.wantsReview(existing)) return "filtered";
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
      if (trigger.kind === "branch_failed") task.brokenSha = trigger.sha;
      // Never from an event anyone can cause, nor from the text of the bot's own review.
      const driver = asks && !(own && trigger.kind === "review") ? namedDriver(trigger.body) : undefined;
      if (driver !== undefined) Object.assign(task, { driver, driverChoice: driver });
      if (asks) {
        task.failures = 0;
        delete task.transientFailures;
      }
      if (task.stage !== "running") {
        task.stage = "queued";
        delete task.waitingOn;
        task.nextRunAt = this.board.now();
      }
      await this.board.save(task);
      if (trigger.commentId !== undefined && trigger.kind === "mention") {
        await this.board.addEffect(task.key, "react", { commentId: trigger.commentId, commentType: trigger.commentType ?? "issue", content: "eyes" });
      }
      this.board.log("info", `${trigger.id} → ${task.key} (${task.stage})`);
      return "stored";
    });
  }

  /** Review feedback matters to a task that is still at work, or blocked. */
  private wantsReview(task: Task | undefined): boolean {
    return task !== undefined && (ACTIVE_STAGES.includes(task.stage) || task.stage === "blocked");
  }

  /**
   * A red watched branch. A fix under way, or blocked, for that branch hears of
   * the newer red commit; otherwise an issue records the failure and becomes
   * the fix's task (its pull request closes it). The issue is an effect like
   * every write, so it is opened once.
   */
  private async intakeRed(trigger: Trigger): Promise<Disposition> {
    const { branch, sha } = trigger;
    if (branch === undefined || sha === undefined) return "filtered";
    if (await this.seen(trigger)) return "duplicate";
    const body = `${trigger.body ?? `CI failed on \`${branch}\`.`} Find the cause and fix it on this branch; the orchestrator commits the fix and opens a pull request into \`${branch}\`.`;
    const under = this.board.all().find((t) => t.repo === trigger.repo && t.origin === "ci" && t.base === branch && this.wantsReview(t));
    if (under !== undefined) return this.intakeOne({ ...trigger, number: under.number, body });
    const key = `${trigger.repo}@${branch}`;
    return this.board.serial(async () => {
      if ([...this.board.store.effects.entries()].some(([, e]) => e.taskKey === key && e.doneAt === undefined)) return "duplicate";
      await this.board.addEffect(key, "issue", {
        trigger: { ...trigger, body },
        title: `CI failed on ${branch} at ${sha.slice(0, 7)}`,
        body: `${trigger.body ?? ""}\n\n${trigger.url ?? ""}\n\nI am looking into it and will open a pull request with the fix.`,
      });
      return "stored";
    });
  }

  /**
   * A review asking for changes on a pull request the bot's own fix opened goes
   * back to that fix as a request, so nobody has to read it to get it acted
   * on; the fix's next push is reviewed again. Bounded by SELF_REVIEW_ROUNDS,
   * after which the pull request waits for a person.
   */
  async selfReview(reviewKey: string, body: string, headSha: string): Promise<void> {
    const review = this.board.store.tasks.get(reviewKey);
    if (review === undefined) return;
    const owner = this.board.findTask(review.repo, review.number);
    if (owner === undefined || owner.key === reviewKey) return;
    const rounds = owner.notes.filter((n) => n.triggerId.startsWith("self-review:")).length;
    if (rounds >= SELF_REVIEW_ROUNDS) {
      this.board.log("info", `${owner.key}: ${rounds} review rounds done; the pull request waits for a person`);
      return;
    }
    await this.intakeOne({ id: `self-review:${review.number}:${headSha}`, source: "manual", kind: "review", repo: review.repo, number: review.number, isPr: true, actor: this.board.config.botLogin, body, receivedAt: this.board.now() }, true);
  }

  private newTask(trigger: Trigger): Task {
    const now = this.board.now();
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
      driver: this.board.config.defaultDriver,
      pending: [],
      notes: [],
      attempts: 0,
      failures: 0,
      history: [],
      createdAt: now,
      updatedAt: now,
    };
  }
}
