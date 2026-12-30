/**
 * Carrying a run on. A classic run left a journal (./loop/journal.ts): the new
 * run starts with every step the old one finished, in the same session, with
 * the same args or new ones. Spur does it by itself for a run that Tack's
 * stop or an error cut off (`resumeOnStart`); `tack spur resume` does it for
 * any run that ended. Pipeline runs keep no journal and start over.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Workflows } from "./host.js";
import { gpuBudget, withGpus } from "./gpus.js";
import { isFatalMessage } from "./loop/errors.js";
import { fruitless, hasJournal } from "./loop/journal.js";
import { isPipeline, type RunBoard, type RunView } from "./runs.js";

type Started = ReturnType<Workflows["run"]>;
type AgentOf = (sessionId: string) => Promise<Agent>;

/** Why this run cannot be carried on, or undefined. */
function refusal(board: RunBoard, run: RunView): string | undefined {
  if (run.saved === undefined) return "it was not started by spur";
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

/** What whoever carries a run on may change. New args take the place of all the old ones. */
export interface Change {
  args?: Record<string, unknown>;
  agents?: number;
  /** GPUs in use at once; molq is told only when one is named here or in new args. */
  gpus?: number;
  provider?: string;
}

export async function resumeRun(board: RunBoard, workflows: Pick<Workflows, "run">, agentOf: AgentOf, id: string, change: Change = {}): Promise<Started & { sessionId: string }> {
  const run = board.get(id);
  if (run === undefined) throw new Error(`run ${id} is not on the board`);
  const refuse = () => {
    const why = refusal(board, run);
    if (why !== undefined) throw new Error(`run ${id} cannot be carried on: ${why}`);
  };
  refuse();
  const saved = run.saved!;
  if (isPipeline(run) && (change.agents !== undefined || change.gpus !== undefined)) throw new Error("a pipeline takes neither a number of agents nor of GPUs");
  const named = change.gpus ?? (change.args === undefined ? undefined : gpuBudget(change.args));
  const gpus = typeof named === "number" ? named : undefined;
  const parent = await agentOf(saved.sessionId);
  // Someone else may have carried it on while the session was being opened: two runs must never share its branches.
  refuse();
  const kept = { ...(change.args ?? (saved.args as Record<string, unknown> | undefined)), ...(change.agents !== undefined && { agents: change.agents }) };
  const args = gpus === undefined ? kept : withGpus(kept, gpus);
  const started = workflows.run({ args, ...(!isPipeline(run) && { resume: id }), ...(gpus !== undefined && { gpus }), provider: change.provider ?? saved.provider, parent });
  board.resumedAs(id, started.runId);
  return { ...started, sessionId: saved.sessionId };
}

/** Carried on this often without finishing one step, a run waits for a person. */
const FRUITLESS = 3;

export interface Resumer {
  board: RunBoard;
  workflows: Pick<Workflows, "run">;
  agentOf: AgentOf;
  journals: string | undefined;
  logger: { info(message: string): void; warn(message: string): void };
}

/** Carry on one run that nobody asked to end; it says why when it does not. */
export async function carryOn({ board, workflows, agentOf, journals, logger }: Resumer, id: string): Promise<void> {
  try {
    const run = board.get(id)!;
    // Begun again it would redo hours of work, and nobody asked for that.
    if (isPipeline(run)) throw new Error("a pipeline starts over; run it again yourself");
    if ((run.value as { status?: string } | undefined)?.status === "fatal_env" || isFatalMessage(run.error)) {
      throw new Error(`it stopped on a fatal environment error (${run.error ?? "fatal_env"}); fix the environment and run \`tack spur resume ${id}\``);
    }
    if (journals !== undefined && hasJournal(journals, id) && fruitless(journals, id) >= FRUITLESS) throw new Error(`it finished no step in its last ${FRUITLESS} starts; carry it on with \`tack spur resume ${id}\``);
    const started = await resumeRun(board, workflows, agentOf, id);
    started.result.catch(() => undefined);
    logger.info(`tack-spur: resumed run ${id} as ${started.runId} in session ${started.sessionId}`);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    board.notResumed(id, why);
    logger.warn(`tack-spur: run ${id} was not resumed: ${why}`);
  }
}

export async function resumeInterrupted(resumer: Resumer): Promise<void> {
  for (const { id } of resumer.board.interrupted) await carryOn(resumer, id);
}
