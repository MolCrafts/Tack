/**
 * Effects out: what the superagent writes to GitHub, durably, in order per
 * task, and once. Each write carries its effect's marker; a try whose answer
 * was lost, to the network or to a crash, is looked for before it is repeated.
 */
import { UnconfirmedWrite, type Tracker, type Written } from "../tracker/types.js";
import type { Workspaces } from "../workspace/workspaces.js";
import { type Board, FINISHED_STAGES } from "./board.js";
import type { Intake } from "./intake.js";
import { mayMerge } from "./merges.js";
import { BOT_MARKER, effectMarker, type Effect, type Task, type Trigger } from "./model.js";

const MAX_EFFECT_TRIES = 8;

/** An effect that is no longer wanted: settled without being a failure. */
class Dropped extends Error {}

export class Outbox {
  constructor(
    private readonly board: Board,
    private readonly tracker: Tracker,
    private readonly workspaces: Workspaces,
    private readonly intake: Intake,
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
    // Said before the write: after a crash the next try knows that GitHub may have it already.
    if (effect.startedAt === undefined) await this.editEffect(effect.id, (e) => ({ ...e, startedAt: this.board.now() }));
    try {
      await this.perform(effect);
      await this.board.serial(async () => {
        const { error: _error, dropped: _dropped, ...rest } = this.board.store.effects.get(effect.id) ?? effect;
        await this.board.store.effects.put(effect.id, { ...rest, doneAt: this.board.now(), tries: effect.tries + 1 });
      });
      return true;
    } catch (error) {
      if (!(error instanceof Dropped)) return this.effectFailed(effect, error);
      this.board.log("info", `effect ${effect.kind} for ${effect.taskKey} dropped: ${error.message}`);
      await this.editEffect(effect.id, ({ error: _error, ...e }) => ({ ...e, doneAt: this.board.now(), dropped: error.message }));
      return true;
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
    const dead = error instanceof UnconfirmedWrite || tries >= MAX_EFFECT_TRIES || (effect.kind !== "issue" && this.board.store.tasks.get(effect.taskKey) === undefined);
    this.board.log("warn", `effect ${effect.kind} for ${effect.taskKey} failed (try ${tries}): ${message}`);
    const open = await this.editEffect(effect.id, (e) => ({ ...e, tries, error: message, nextAt: this.board.now() + Math.min(5_000 * 2 ** tries, 300_000), ...(dead && { doneAt: this.board.now() }) }));
    if (open && dead) await this.board.serial(() => this.handOver(effect, message));
    return false;
  }

  /** An effect that will not happen: later ones of its task depend on it (a pull request needs its push), so they go too and a person is needed. Caller holds the lock. */
  private async handOver(effect: Effect, message: string): Promise<void> {
    for (const [id, later] of [...this.board.store.effects.entries()]) {
      if (later.taskKey === effect.taskKey && later.doneAt === undefined && later.seq > effect.seq) await this.board.store.effects.put(id, { ...later, doneAt: this.board.now(), error: "skipped: an earlier effect failed" });
    }
    const task = this.board.store.tasks.get(effect.taskKey);
    if (task === undefined || task.stage === "running") return;
    // A finished task (a review whose post never got through) stays finished, and says what failed.
    await this.board.save({ ...structuredClone(task), ...(!FINISHED_STAGES.includes(task.stage) && { stage: "blocked" as const }), lastError: `${effect.kind}: ${message}` });
  }

  /** What this effect wrote on an earlier try whose answer was lost, by the marker in it. */
  private async written(effect: Effect, repo: string, what: { kind: "issue" } | { kind: "comment" | "review"; number: number }): Promise<number | undefined> {
    if (effect.startedAt === undefined || effect.uid === undefined) return undefined;
    return this.tracker.posted(repo, { ...what, since: effect.startedAt } as Written, effectMarker(effect.uid));
  }

  private async perform(effect: Effect): Promise<void> {
    const p = effect.payload;
    const signed = (body: string): string => `${body}\n${BOT_MARKER}${effect.uid !== undefined ? `\n${effectMarker(effect.uid)}` : ""}`;
    if (effect.kind === "issue") {
      const trigger = p.trigger as Trigger;
      const number = (await this.written(effect, trigger.repo, { kind: "issue" })) ?? (await this.tracker.writer.openIssue(trigger.repo, { title: String(p.title), body: signed(String(p.body)) }));
      this.board.log("info", `${effect.taskKey} is red; #${number} is for the fix`);
      await this.intake.intakeOne({ ...trigger, number });
      return;
    }
    const task = this.board.store.tasks.get(effect.taskKey);
    if (task === undefined) throw new Error("task is gone");
    switch (effect.kind) {
      case "react":
        return this.tracker.writer.react(task.repo, p.commentId as number, p.commentType as "issue" | "review", p.content as "eyes");
      case "comment": {
        if ((await this.written(effect, task.repo, { kind: "comment", number: task.number })) !== undefined) return;
        return this.tracker.writer.comment(task.repo, task.number, signed(String(p.body).replace("{{pr}}", task.prNumber !== undefined ? `#${task.prNumber}` : "(not opened)")));
      }
      case "push": {
        if (task.workspace === undefined || task.branch === undefined) throw new Error("no workspace to push");
        const sha = await this.workspaces.push({ repo: task.repo, path: task.workspace, branch: task.branch, signal: this.board.stopping.signal });
        await this.board.update(task.key, (t) => void (t.pushedSha = sha));
        return;
      }
      case "review":
        if ((await this.written(effect, task.repo, { kind: "review", number: task.number })) !== undefined) return;
        await this.tracker.writer.review(task.repo, task.number, { body: signed(String(p.body)), ...(typeof p.commitId === "string" && { commitId: p.commitId }) });
        return;
      case "merge":
        return this.performMerge(effect, task);
      case "pull_request": {
        if (task.branch === undefined || task.base === undefined) throw new Error("no branch for a pull request");
        const number = await this.tracker.writer.pullRequest(task.repo, { head: task.branch, base: task.base, title: String(p.title), body: signed(String(p.body)) });
        await this.board.update(task.key, (t) => void (t.prNumber = number));
        return;
      }
    }
  }

  /** CI is asked for once more: it may have turned since the merge was wanted, and a try may come minutes later. */
  private async performMerge(effect: Effect, task: Task): Promise<void> {
    const sha = String(effect.payload.sha);
    if (task.prNumber === undefined) throw new Error("no pull request to merge");
    if (effect.startedAt !== undefined && (await this.tracker.issue(task.repo, task.prNumber))?.merged) return;
    const ci = await this.tracker.checks(task.repo, sha);
    if (!mayMerge(ci)) {
      await this.board.update(task.key, (t) => {
        if (t.mergeSha === sha) delete t.mergeSha; // may be asked for again
      });
      throw new Dropped(`CI of ${sha.slice(0, 7)} is ${ci}`);
    }
    await this.tracker.writer.merge(task.repo, task.prNumber, { sha, title: String(effect.payload.title) });
  }
}
