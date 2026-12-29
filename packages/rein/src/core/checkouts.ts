/** When the checkouts of finished tasks go. */
import type { Workspaces } from "../workspace/workspaces.js";
import { type Board, FINISHED_STAGES } from "./board.js";

export class Checkouts {
  /** Those being removed, by task key; the task does not run meanwhile. */
  readonly removing = new Map<string, Promise<void>>();

  constructor(
    private readonly board: Board,
    private readonly workspaces: Workspaces,
    /** Whether a reader is in the task's checkout. */
    private readonly busy: (key: string) => boolean,
  ) {}

  /**
   * Remove a finished task's checkout, unless its reader is still running (the
   * attempt's end calls this again). Not awaited under the lock. `workspace`
   * stays on the task until the checkout is gone, so a removal that was cut off
   * is found again by `reconcile`.
   */
  dropWorkspace(key: string): void {
    const task = this.board.store.tasks.get(key);
    if (task === undefined || !FINISHED_STAGES.includes(task.stage) || this.busy(key) || this.removing.has(key)) return;
    const removal = this.workspaces.remove(task.repo, task.number)
      .then(() => this.board.serial(async () => {
        const current = this.board.store.tasks.get(key);
        if (current?.workspace === undefined) return;
        const { workspace: _removed, ...rest } = structuredClone(current);
        await this.board.store.tasks.put(key, rest); // not `save`: a removal is no news of the task
      }))
      .catch((error: unknown) => this.board.log("warn", `remove workspace of ${key}: ${String(error)}`))
      .finally(() => this.removing.delete(key));
    this.removing.set(key, removal);
  }
}
