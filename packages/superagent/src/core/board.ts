/**
 * The engine's hold on the store: every read-modify-write of a task or an
 * effect goes through here, one at a time. What the other parts of the engine
 * share (configuration, clock, log, whether the host is stopping) comes with it.
 */
import { randomUUID } from "node:crypto";
import type { SuperagentConfig } from "../config.js";
import { ACTIVE_STAGES, taskKey, type Effect, type EffectKind, type Task, type TaskStage } from "./model.js";
import type { Store } from "./store.js";

export type Log = (level: "info" | "warn" | "error", message: string) => void;

export const FINISHED_STAGES: readonly TaskStage[] = ["done", "failed", "cancelled"];
const MAX_NOTES = 30;

export class Board {
  /** Aborted when the host stops. */
  readonly stopping = new AbortController();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    readonly config: SuperagentConfig,
    readonly store: Store,
    readonly log: Log,
    readonly now: () => number,
  ) {}

  get stopped(): boolean {
    return this.stopping.signal.aborted;
  }

  /** Resolves when every write asked for so far is done. */
  async settled(): Promise<void> {
    await this.chain;
  }

  /** Serialize every read-modify-write of the store. */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async save(task: Task): Promise<void> {
    task.updatedAt = this.now();
    if (task.history.length > 20) task.history = task.history.slice(-20);
    const open = new Set([...task.pending, ...(task.consumed ?? [])]);
    const extra = task.notes.length - MAX_NOTES;
    if (extra > 0) task.notes = task.notes.filter((note, i) => i >= extra || open.has(note.triggerId));
    await this.store.tasks.put(task.key, task);
  }

  update(key: string, mutate: (task: Task) => void | Promise<void>): Promise<Task | undefined> {
    return this.serial(async () => {
      const task = this.store.tasks.get(key);
      if (task === undefined) return undefined;
      const copy = structuredClone(task);
      await mutate(copy);
      await this.save(copy);
      return copy;
    });
  }

  async addEffect(taskKey: string, kind: EffectKind, payload: Record<string, unknown>): Promise<void> {
    const global = this.store.global.get();
    global.effectSeq += 1;
    await this.store.global.set(global);
    const effect: Effect = { id: `${global.effectSeq}`, uid: randomUUID(), taskKey, seq: global.effectSeq, kind, payload, tries: 0, nextAt: this.now() };
    await this.store.effects.put(effect.id, effect);
  }

  /** Settle a task's unwritten effects without writing them. Caller holds the lock. */
  async dropEffects(key: string, reason: string): Promise<void> {
    for (const [id, effect] of [...this.store.effects.entries()]) {
      if (effect.taskKey !== key || effect.doneAt !== undefined) continue;
      const { error: _error, ...rest } = effect;
      await this.store.effects.put(id, { ...rest, doneAt: this.now(), dropped: reason });
    }
  }

  all(): Task[] {
    return [...this.store.tasks.entries()].map(([, task]) => task);
  }

  /**
   * The task an event on `number` belongs to: the task of that number, unless
   * it only reviews a pull request that an active fix owns (the fix opened it),
   * where the fix hears of its checks and requests.
   */
  findTask(repo: string, number: number): Task | undefined {
    const direct = this.store.tasks.get(taskKey(repo, number));
    if (direct !== undefined && direct.origin !== "review") return direct;
    for (const [, task] of this.store.tasks.entries()) {
      if (task.repo === repo && task.prNumber === number && task.number !== number && ACTIVE_STAGES.includes(task.stage)) return task;
    }
    return direct;
  }
}
