/**
 * resumeOnStart: each autodev run the last restart cut off is run again with
 * the same args and provider, in the same session. DSH's workflow engine keeps
 * no checkpoint, but the loop is driven by its ledger in the target repository
 * (pending / in_progress / done), so the new run carries on where that stands.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { RunBoard } from "./runs.js";

interface Starter {
  run(request: { args?: unknown; provider?: string; parent: Agent }): { runId: string; result: Promise<unknown> };
}

export async function resumeInterrupted(board: RunBoard, workflows: Starter, agentOf: (sessionId: string) => Promise<Agent>, logger: { info(message: string): void; warn(message: string): void }): Promise<void> {
  for (const run of board.interrupted) {
    const saved = run.saved!;
    try {
      const parent = await agentOf(saved.sessionId);
      const started = workflows.run({ ...(saved.args !== undefined && { args: saved.args }), provider: saved.provider, parent });
      started.result.catch(() => undefined);
      board.resumedAs(run.id, started.runId);
      logger.info(`tack-autodev: resumed run ${run.id} as ${started.runId} in session ${saved.sessionId}`);
    } catch (error) {
      logger.warn(`tack-autodev: cannot resume run ${run.id} in session ${saved.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
