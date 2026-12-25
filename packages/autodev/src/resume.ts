/**
 * Carrying a run on. A classic run left a journal (./loop/journal.ts): the new
 * run starts with every step the old one finished, in the same session and
 * with the same args. `tack autodev resume` does it for one run, `resumeOnStart`
 * for each run the last restart cut off. Pipeline runs keep no journal and
 * start over.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Workflows } from "./host.js";
import { hasJournal } from "./loop/journal.js";
import type { RunBoard, RunView } from "./runs.js";

type Started = ReturnType<Workflows["run"]>;
type AgentOf = (sessionId: string) => Promise<Agent>;

const isPipeline = (run: RunView): boolean => (run.saved?.args as { pipeline?: unknown } | undefined)?.pipeline !== undefined;

/** Why this run cannot be carried on, or undefined. */
function refusal(board: RunBoard, run: RunView): string | undefined {
  if (run.saved === undefined) return "it was not started by autodev";
  if (run.status === "running") return "it is still going";
  if (run.resumedAs !== undefined && board.get(run.resumedAs) !== undefined) return `it was carried on as ${run.resumedAs}: name that one`;
  // Replaying a pipeline that publishes could open another PR; it has a recovery of its own.
  if (isPipeline(run) && (run.saved.args as { deliver?: unknown }).deliver === "pr") return "it publishes: check its delivery first";
  return undefined;
}

/** Whether there is a journal to carry this run on from, and something left to do. */
export function resumable(board: RunBoard, run: RunView, journals: string | undefined): boolean {
  const unfinished = (run.value as { unfinished?: unknown[] } | undefined)?.unfinished ?? [];
  return journals !== undefined && (run.status !== "completed" || unfinished.length > 0) && refusal(board, run) === undefined && hasJournal(journals, run.id);
}

export async function resumeRun(board: RunBoard, workflows: Pick<Workflows, "run">, agentOf: AgentOf, id: string, change: { agents?: number } = {}): Promise<Started & { sessionId: string }> {
  const run = board.get(id);
  if (run === undefined) throw new Error(`run ${id} is not on the board`);
  const refuse = () => {
    const why = refusal(board, run);
    if (why !== undefined) throw new Error(`run ${id} cannot be carried on: ${why}`);
  };
  refuse();
  const saved = run.saved!;
  const parent = await agentOf(saved.sessionId);
  // Someone else may have carried it on while the session was being opened: two runs must never share its branches.
  refuse();
  const started = workflows.run({ args: { ...(saved.args as Record<string, unknown> | undefined), ...change }, ...(!isPipeline(run) && { resume: id }), provider: saved.provider, parent });
  board.resumedAs(id, started.runId);
  return { ...started, sessionId: saved.sessionId };
}

export async function resumeInterrupted(board: RunBoard, workflows: Pick<Workflows, "run">, agentOf: AgentOf, logger: { info(message: string): void; warn(message: string): void }): Promise<void> {
  for (const { id } of board.interrupted) {
    try {
      const started = await resumeRun(board, workflows, agentOf, id);
      started.result.catch(() => undefined);
      logger.info(`tack-autodev: resumed run ${id} as ${started.runId} in session ${started.sessionId}`);
    } catch (error) {
      logger.warn(`tack-autodev: run ${id} was not resumed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
