/** When a fix's pull request may be merged: reviewed and found clean, and its commit's CI clear. */
import type { ChecksState, Tracker } from "../tracker/types.js";
import type { Board } from "./board.js";
import { taskKey, type Task } from "./model.js";

/** Whether a commit's CI lets it be merged: all of it passed, or the repository runs none. */
export function mayMerge(ci: ChecksState): boolean {
  return ci === "success" || ci === "none";
}

export class Merges {
  constructor(
    private readonly board: Board,
    private readonly tracker: Tracker,
  ) {}

  /** A clean independent review of the head a fix pushed: the fix may be merged once its CI allows. */
  async approve(reviewKey: string, headSha: string): Promise<void> {
    const review = this.board.store.tasks.get(reviewKey);
    if (review === undefined) return;
    const owner = this.board.findTask(review.repo, review.number);
    if (owner === undefined || owner.key === reviewKey || owner.pushedSha !== headSha) return;
    await this.board.update(owner.key, (t) => void (t.approvedSha = headSha));
    await this.mergeIfReady(owner.key);
  }

  /**
   * Merge a fix's pull request when an independent review approved its pushed
   * head and GitHub says that commit's CI passed as a whole, or that the
   * repository runs none. A failing or running CI waits: a failure comes back
   * to the fix as usual.
   */
  async mergeIfReady(key: string): Promise<void> {
    const task = this.board.store.tasks.get(key);
    const sha = task?.pushedSha;
    if (task === undefined || sha === undefined || task.prNumber === undefined || task.stage !== "waiting" || task.approvedSha !== sha || task.mergeSha === sha) return;
    try {
      if (!mayMerge(await this.tracker.checks(task.repo, sha))) return;
    } catch (error) {
      this.board.log("warn", `${key}: cannot read CI for ${sha.slice(0, 7)}, not merging yet: ${error instanceof Error ? error.message : String(error)}`);
      return; // reconcile asks again
    }
    await this.board.serial(async () => {
      const current = this.board.store.tasks.get(key);
      if (current === undefined || current.stage !== "waiting" || current.pushedSha !== sha || current.approvedSha !== sha || current.mergeSha === sha) return;
      await this.requestMerge(current, sha);
    });
  }

  /** Ask for the merge of `sha` (inside the lock). */
  private async requestMerge(task: Task, sha: string): Promise<void> {
    const copy = structuredClone(task);
    copy.mergeSha = sha;
    await this.board.save(copy);
    // The squash commit takes the pull request's title (its review task's), not the issue's.
    const pr = task.prNumber === undefined ? undefined : this.board.store.tasks.get(taskKey(task.repo, task.prNumber));
    const title = pr !== undefined && pr.title !== "" ? pr.title : copy.title !== "" ? copy.title : `Resolve #${copy.number}`;
    await this.board.addEffect(task.key, "merge", { sha, title });
    this.board.log("info", `${task.key}: merging #${task.prNumber} at ${sha.slice(0, 7)} (reviewed, CI clear)`);
  }
}
