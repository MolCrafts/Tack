/** The checkouts of tasks as the engine sees them: whose policy they follow, and when they go. */
import { existsSync } from "node:fs";
import { parseWorkflow, type Workflow } from "../workflow.js";
import type { Workspaces } from "../workspace/workspaces.js";
import { type Board, FINISHED_STAGES } from "./board.js";
import type { Task } from "./model.js";

export class Checkouts {
  /** Those being removed, by task key; the task does not run meanwhile. */
  readonly removing = new Map<string, Promise<void>>();

  constructor(
    private readonly board: Board,
    private readonly workspaces: Workspaces,
    /** Whether a worker is in the task's checkout. */
    private readonly busy: (key: string) => boolean,
  ) {}

  /**
   * Remove a finished task's checkout, unless its worker is still running (the
   * attempt's end calls this again). Not awaited under the lock: before_remove
   * may take minutes. `workspace` stays on the task until the checkout is gone,
   * so a removal that was cut off is found again by `reconcile`.
   */
  dropWorkspace(key: string): void {
    const task = this.board.store.tasks.get(key);
    if (task === undefined || !FINISHED_STAGES.includes(task.stage) || this.busy(key) || this.removing.has(key)) return;
    const removal = this.removeWorkspace(task)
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

  private async removeWorkspace(task: Task): Promise<void> {
    const path = this.workspaces.path(task.repo, task.number);
    if (!existsSync(path)) return;
    let hooks: Workflow["hooks"] | undefined;
    try {
      // Not in a review's checkout, which holds someone else's code.
      if (task.branch !== undefined && task.base !== undefined && (await this.workspaces.branchOf(path)) === task.branch) hooks = (await this.policy(task.repo, task.base)).hooks;
    } catch {
      hooks = undefined;
    }
    await this.workspaces.remove({ repo: task.repo, number: task.number, hooks, env: this.hookEnv(task), signal: this.board.stopping.signal });
  }

  /** The repository's WORKFLOW.md as merged into `base`: never the copy in a checkout, which a worker may have edited. */
  async policy(repo: string, base: string): Promise<Workflow> {
    return parseWorkflow(await this.workspaces.fileOn(repo, base, "WORKFLOW.md"));
  }

  hookEnv(task: Task): Record<string, string> {
    return { SUPERAGENT_REPO: task.repo, SUPERAGENT_NUMBER: String(task.number), SUPERAGENT_BRANCH: task.branch ?? "", SUPERAGENT_TASK: task.key };
  }
}
