/**
 * Events in: dedupe, who may ask for what, and the task each one belongs to.
 * Nothing is lost to an outage: an event GitHub has to be asked about first is
 * kept until it answers.
 */
import { randomUUID } from "node:crypto";
import type { Tracker } from "../tracker/types.js";
import { type Board, FINISHED_STAGES } from "./board.js";
import { failureBackoffMs, taskKey, type Task, type TaskStage, type Trigger, type TriggerKind } from "./model.js";
import type { Repositories } from "./repositories.js";
import type { Deferred } from "./store.js";

/** `deferred`: GitHub could not say whether the sender may direct the bot; kept, and asked again. */
export type Disposition = "stored" | "duplicate" | "filtered" | "deferred";

/** What a person asks for: it needs write access. */
const HUMAN_KINDS: readonly TriggerKind[] = ["mention", "enqueue"];
const DAY_MS = 24 * 3600_000;
/** Events whose sender could not be checked: how many are kept, and for how long. */
const MAX_DEFERRED = 500;
const DEFER_LIMIT_MS = 7 * DAY_MS;

export class Intake {
  constructor(
    private readonly board: Board,
    private readonly tracker: Tracker,
    private readonly repositories: Repositories,
    /** Closes out a task; called with the lock held. */
    private readonly finish: (task: Task, stage: TaskStage, reason: string) => Promise<Task>,
  ) {}

  /** Events from outside: GitHub's webhook and polling. */
  async intake(triggers: readonly Trigger[]): Promise<Disposition[]> {
    const out: Disposition[] = [];
    for (const trigger of triggers) out.push(await this.receive(trigger));
    return out;
  }

  async enqueue(spec: { repo: string; number: number; body: string }): Promise<Disposition> {
    return this.intakeOne({
      id: `enqueue:${randomUUID()}`,
      source: "manual",
      kind: "enqueue",
      repo: spec.repo,
      number: spec.number,
      isPr: false,
      actor: "owner",
      body: spec.body,
      receivedAt: this.board.now(),
    }, true);
  }

  /** One event from outside. When GitHub does not answer what has to be asked first, the event is kept and asked about again. */
  async receive(trigger: Trigger): Promise<Disposition> {
    if (!this.repositories.repos().includes(trigger.repo)) return "filtered";
    try {
      return await this.intakeOne(trigger);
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

  /** Whether an event was taken before. One that GitHub still reports is remembered from now on, so it does not come back as news after the retention. */
  private async seen({ repo, id }: Trigger): Promise<boolean> {
    const key = `${repo} ${id}`;
    const at = this.board.store.triggers.get(key);
    if (at !== undefined && this.board.now() - at > DAY_MS) await this.board.store.triggers.put(key, this.board.now());
    return at !== undefined;
  }

  /**
   * Take one event. `own` marks what the owner asks for through the panel or a
   * tool: only a caller in here can say so, nothing in the event can. Everyone
   * else's request needs write access to the repository.
   */
  private async intakeOne(trigger: Trigger, own = false): Promise<Disposition> {
    if (!this.repositories.repos().includes(trigger.repo)) return "filtered";
    if (await this.seen(trigger)) return "duplicate";
    const asks = HUMAN_KINDS.includes(trigger.kind);
    // Permission is checked outside the lock (a network call), then rechecked for dedupe inside.
    const allowed = own || !asks || (await this.tracker.canDirect(trigger.repo, trigger.actor));
    return this.board.serial(async () => {
      if (await this.seen(trigger)) return "duplicate";
      await this.board.store.triggers.put(`${trigger.repo} ${trigger.id}`, this.board.now());
      if (!allowed) {
        this.board.log("info", `ignored ${trigger.id}: @${trigger.actor} has no write access to ${trigger.repo}`);
        return "filtered";
      }
      const existing = this.board.store.tasks.get(taskKey(trigger.repo, trigger.number));
      if (trigger.kind === "closed" || trigger.kind === "merged") {
        if (existing === undefined || FINISHED_STAGES.includes(existing.stage)) return "filtered";
        await this.finish(existing, "cancelled", `${trigger.isPr ? "pull request" : "issue"} ${trigger.kind}`);
        return "stored";
      }
      // An issue is answered unasked once, and a head reviewed once.
      if (trigger.kind === "opened" && existing !== undefined) return "filtered";
      if (trigger.kind === "pushed" && existing?.reviewedSha === trigger.sha) return "filtered";
      const task = existing !== undefined ? structuredClone(existing) : this.newTask(trigger);
      task.notes.push({ triggerId: trigger.id, kind: trigger.kind, actor: trigger.actor, ...(trigger.body !== undefined && { body: trigger.body }), at: trigger.receivedAt });
      task.pending.push(trigger.id);
      if (asks) {
        task.failures = 0;
        delete task.transientFailures;
      }
      if (task.stage !== "running") {
        task.stage = "queued";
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

  private newTask(trigger: Trigger): Task {
    const now = this.board.now();
    return {
      key: taskKey(trigger.repo, trigger.number),
      repo: trigger.repo,
      number: trigger.number,
      isPr: trigger.isPr,
      title: "",
      ...(trigger.url !== undefined && { url: trigger.url }),
      stage: "queued",
      mode: trigger.kind === "pushed" ? "review" : "answer",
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
