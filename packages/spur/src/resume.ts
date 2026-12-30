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
import { fruitless, hasJournal, markJournalResumed, readJournalMeta } from "./loop/journal.js";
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
  const value = run.value as { unfinished?: unknown[]; status?: string } | undefined;
  const unfinished = value?.unfinished ?? [];
  const resumableCompleted =
    unfinished.length > 0 ||
    (run.stopPolicy !== undefined && run.stopPolicy !== "immediate") ||
    value?.status === "max_waves" ||
    value?.status === "after_items" ||
    value?.status === "after_queue";
  return journals !== undefined && (run.status !== "completed" || resumableCompleted) && refusal(board, run) === undefined && hasJournal(journals, run.id);
}

/** What whoever carries a run on may change. New args take the place of all the old ones. */
export interface Change {
  args?: Record<string, unknown>;
  agents?: number;
  /** GPUs in use at once; molq is told only when one is named here or in new args. */
  gpus?: number;
  provider?: string;
  /** Additional census waves to allow on top of previous waves when continuing after `max_waves` / `after_queue`. */
  moreWaves?: number;
}

export interface ResumeOptions {
  /** Directory containing `<run>.jsonl` files, enabling cross-version resume even if `board.json` was cleared. */
  journals?: string;
  /** Default provider when falling back to a journal-only run without board metadata. */
  fallbackProvider?: string;
  /** Opens a fresh session in saved `cwd` if the stored `sessionId` is invalid after an upgrade. */
  openFallback?(cwd: string): Promise<{ agent: Agent; sessionId: string }>;
}

export async function resumeRun(board: RunBoard, workflows: Pick<Workflows, "run">, agentOf: AgentOf, id: string, change: Change = {}, options: ResumeOptions = {}): Promise<Started & { sessionId: string }> {
  const run = board.get(id);
  const meta = options.journals !== undefined && hasJournal(options.journals, id) ? readJournalMeta(options.journals, id) : undefined;
  let saved: NonNullable<RunView["saved"]>;
  let pipeline: boolean;
  if (run !== undefined) {
    const refuse = () => {
      const why = refusal(board, run);
      if (why !== undefined) throw new Error(`run ${id} cannot be carried on: ${why}`);
    };
    refuse();
    saved = run.saved!;
    pipeline = isPipeline(run);
  } else {
    if (meta === undefined) throw new Error(`run ${id} is not on the board`);
    if (meta.resumedAs !== undefined) throw new Error(`run ${id} cannot be carried on: it was carried on as ${meta.resumedAs}: name that one`);
    saved = {
      provider: meta.provider ?? options.fallbackProvider ?? "codex",
      sessionId: meta.sessionId ?? "",
      cwd: meta.cwd ?? "",
      ...(meta.args !== undefined && { args: meta.args }),
    };
    pipeline = (meta.args as { pipeline?: unknown } | undefined)?.pipeline !== undefined;
  }
  if (pipeline && (change.agents !== undefined || change.gpus !== undefined)) throw new Error("a pipeline takes neither a number of agents nor of GPUs");
  const named = change.gpus ?? (change.args === undefined ? undefined : gpuBudget(change.args));
  const gpus = typeof named === "number" ? named : undefined;
  let sessionId = saved.sessionId;
  let parent: Agent;
  try {
    if (!sessionId) throw new Error("journal has no sessionId");
    parent = await agentOf(sessionId);
  } catch (error) {
    if (options.openFallback !== undefined && saved.cwd) {
      const opened = await options.openFallback(saved.cwd);
      parent = opened.agent;
      sessionId = opened.sessionId;
    } else {
      throw error;
    }
  }
  // Someone else may have carried it on while the session was being opened: two runs must never share its branches.
  if (run !== undefined) {
    const why = refusal(board, run);
    if (why !== undefined) throw new Error(`run ${id} cannot be carried on: ${why}`);
  }
  const kept: Record<string, unknown> = { ...(change.args ?? (saved.args as Record<string, unknown> | undefined)), ...(change.agents !== undefined && { agents: change.agents }) };
  const prevValue = run?.value as { status?: string; waves?: number } | undefined;
  const prevWaves = typeof prevValue?.waves === "number" ? prevValue.waves : (meta?.waves ?? 0);
  const prevStatus = prevValue?.status ?? (meta?.stopPolicy === "after_queue" ? "after_queue" : undefined);
  const currentMax = typeof kept.max_waves === "number" ? kept.max_waves : kept.max_waves === null ? null : 3;
  if (change.moreWaves !== undefined && change.moreWaves > 0 && currentMax !== null) {
    kept.max_waves = Math.max(prevWaves, currentMax) + change.moreWaves;
  } else if (change.args?.max_waves === undefined && currentMax !== null && (prevStatus === "max_waves" || prevStatus === "after_queue")) {
    kept.max_waves = Math.max(prevWaves, currentMax) + 3;
  }
  const args = gpus === undefined ? kept : withGpus(kept, gpus);
  const started = workflows.run({ args, ...(!pipeline && { resume: id }), ...(gpus !== undefined && { gpus }), provider: change.provider ?? saved.provider, parent });
  if (run !== undefined) board.resumedAs(id, started.runId);
  if (!pipeline && options.journals !== undefined && hasJournal(options.journals, id)) {
    markJournalResumed(options.journals, id, started.runId);
  }
  return { ...started, sessionId };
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
