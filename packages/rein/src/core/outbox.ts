/**
 * Effects out: what the rein writes to GitHub, durably, in order per
 * task, and once. Each write carries its effect's marker; a try whose answer
 * was lost, to the network or to a crash, is looked for before it is repeated.
 */
import { UnconfirmedWrite, type Tracker, type Written } from "../tracker/types.js";
import { type Board, FINISHED_STAGES } from "./board.js";
import { BOT_MARKER, effectMarker, type Effect } from "./model.js";

const MAX_EFFECT_TRIES = 8;

export class Outbox {
  constructor(
    private readonly board: Board,
    private readonly tracker: Tracker,
  ) {}

  /** Write what is due: the effects of one task in order, one that failed holding back the rest of its task. */
  async runEffects(): Promise<void> {
    const now = this.board.now();
    const open = [...this.board.store.effects.entries()].map(([, e]) => e).filter((e) => e.doneAt === undefined).sort((a, b) => a.seq - b.seq);
    const held = new Set<string>();
    for (const { id } of open) {
      if (this.board.stopped) return;
      const effect = this.board.store.effects.get(id);
      if (effect === undefined || effect.doneAt !== undefined || held.has(effect.taskKey)) continue;
      if (effect.nextAt > now || !(await this.runEffect(effect))) held.add(effect.taskKey);
    }
  }

  /** Try one effect; true when it is settled. */
  private async runEffect(effect: Effect): Promise<boolean> {
    // Confirm under the lock that the effect was not dropped by a concurrent cancel,
    // and record `startedAt` before the first write so after a crash the next try checks GitHub first.
    const active = await this.board.serial(async () => {
      const current = this.board.store.effects.get(effect.id);
      if (current === undefined || current.doneAt !== undefined) return false;
      if (current.startedAt === undefined) await this.board.store.effects.put(effect.id, { ...current, startedAt: this.board.now() });
      return true;
    });
    if (!active) return true;
    try {
      await this.perform(effect);
      await this.board.serial(async () => {
        const { error: _error, dropped: _dropped, ...rest } = this.board.store.effects.get(effect.id) ?? effect;
        await this.board.store.effects.put(effect.id, { ...rest, doneAt: this.board.now(), tries: effect.tries + 1 });
      });
      return true;
    } catch (error) {
      return this.effectFailed(effect, error);
    }
  }

  /** Change an effect that is still to be done; one settled meanwhile (its task was cancelled) stays settled. */
  private async editEffect(id: string, change: (effect: Effect) => Effect): Promise<boolean> {
    return this.board.serial(async () => {
      const current = this.board.store.effects.get(id);
      if (current === undefined || current.doneAt !== undefined) return false;
      await this.board.store.effects.put(id, change(current));
      return true;
    });
  }

  private async effectFailed(effect: Effect, error: unknown): Promise<false> {
    const tries = effect.tries + 1;
    const message = error instanceof Error ? error.message : String(error);
    const unconfirmed = error instanceof UnconfirmedWrite;
    const dead = unconfirmed || tries >= MAX_EFFECT_TRIES || this.board.store.tasks.get(effect.taskKey) === undefined;
    this.board.log("warn", `effect ${effect.kind} for ${effect.taskKey} failed (try ${tries}): ${message}`);
    const open = await this.editEffect(effect.id, (e) => ({ ...e, tries, error: message, nextAt: this.board.now() + Math.min(5_000 * 2 ** tries, 300_000), ...(dead && { doneAt: this.board.now() }) }));
    if (open && dead) await this.board.serial(() => this.handOver(effect, message, unconfirmed));
    return false;
  }

  /** An effect that will not happen: a reaction is not missed, but words that never got through need a person. Caller holds the lock. */
  private async handOver(effect: Effect, message: string, unconfirmed: boolean): Promise<void> {
    if (effect.kind === "react") return;
    const task = this.board.store.tasks.get(effect.taskKey);
    if (task === undefined || task.stage === "running") return;
    // A finished task (a review whose post never got through) stays finished, and says what failed.
    const copy = structuredClone(task);
    if (!FINISHED_STAGES.includes(copy.stage)) copy.stage = "blocked";
    // If a review definitely never reached GitHub, do not leave its commit marked as reviewed.
    if (!unconfirmed && effect.kind === "review" && copy.reviewedSha === effect.payload.commitId) delete copy.reviewedSha;
    copy.lastError = `${effect.kind}: ${message}`;
    await this.board.save(copy);
  }

  private async perform({ kind, payload: p, uid, taskKey, startedAt }: Effect): Promise<void> {
    const task = this.board.store.tasks.get(taskKey);
    if (task === undefined) throw new Error("task is gone");
    const { repo, number } = task;
    if (kind === "react") return this.tracker.writer.react(repo, p.commentId as number, p.commentType as "issue" | "review", p.content as "eyes");
    // An earlier try whose answer was lost may have written it.
    if (startedAt !== undefined && (await this.tracker.posted(repo, { kind, number, since: startedAt }, effectMarker(uid)))) return;
    const body = `${String(p.body)}\n${BOT_MARKER}\n${effectMarker(uid)}`;
    if (kind === "comment") return this.tracker.writer.comment(repo, number, body);
    await this.tracker.writer.review(repo, number, { body, commitId: String(p.commitId) });
  }
}
