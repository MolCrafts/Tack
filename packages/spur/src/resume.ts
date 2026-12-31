/**
 * Carrying a run on. A run left a journal (./loop/journal.ts): the new
 * run starts with every step the old one finished, in the same session, with
 * the same args or new ones. Spur does it by itself for a run that Tack's
 * stop or an error cut off (`resumeOnStart`); `tack spur resume` does it for
 * any run that ended.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Workflows } from "./host.js";
import { gpuBudget, withGpus } from "./gpus.js";
import { isFatalMessage } from "./loop/errors.js";
import { fruitless, hasJournal, type JournalMeta, markJournalResumed, readJournalMeta } from "./loop/journal.js";
import type { RunBoard, RunView } from "./runs.js";

type Started = ReturnType<Workflows["run"]>;
type AgentOf = (sessionId: string) => Promise<Agent>;

/** Why this run cannot be carried on, or undefined; `run` where the board has it, `meta` where its journal is read. */
function refusal(run: RunView | undefined, meta?: JournalMeta): string | undefined {
  if (run !== undefined && run.saved === undefined) return "it was not started by spur";
  if (run?.status === "running") return "it is still going";
  const next = run?.resumedAs ?? meta?.resumedAs;
  return next && `it was carried on as ${next}: name that one`;
}

/** Whether there is a journal to carry this run on from, and something left to do. */
export function resumable(_board: RunBoard, run: RunView, journals: string | undefined): boolean {
  const { unfinished = [], status } = (run.value ?? {}) as { unfinished?: unknown[]; status?: string };
  const leftOver = run.status !== "completed" || unfinished.length > 0 || (run.stopPolicy ?? "immediate") !== "immediate" || status === "max_waves";
  return leftOver && refusal(run) === undefined && journals !== undefined && hasJournal(journals, run.id);
}

/** What whoever carries a run on may change. New args take the place of all the old ones. */
export interface Change {
  args?: Record<string, unknown>;
  agents?: number;
  /** GPUs in use at once; molq is told only when one is named here or in new args. */
  gpus?: number;
  provider?: string;
  /** Waves on top of those it had. */
  moreWaves?: number;
}

export interface ResumeOptions {
  /** Where the journals are: with one, a run that the board has forgotten is carried on too. */
  journals?: string;
  /** For a journal that names no provider. */
  fallbackProvider?: string;
  /** Opens a session in the run's directory when its own is gone. */
  openFallback?(cwd: string): Promise<{ agent: Agent; sessionId: string }>;
}

/** Waves of a run that named no number (./loop/settings.ts), and those it gets more when it had used them up. */
const WAVES = 3;

export async function resumeRun(board: RunBoard, workflows: Pick<Workflows, "run">, agentOf: AgentOf, id: string, change: Change = {}, { journals, fallbackProvider, openFallback }: ResumeOptions = {}): Promise<Started & { sessionId: string }> {
  const look = () => {
    const run = board.get(id);
    const meta = journals !== undefined && hasJournal(journals, id) ? readJournalMeta(journals, id) : undefined;
    if (run === undefined && meta === undefined) throw new Error(`run ${id} is not on the board`);
    const why = refusal(run, meta);
    if (why !== undefined) throw new Error(`run ${id} cannot be carried on: ${why}`);
    return { run, meta };
  };
  const { run, meta } = look();
  const saved = run?.saved ?? { provider: meta!.provider ?? fallbackProvider, sessionId: meta!.sessionId!, cwd: meta!.cwd!, args: meta!.args };
  const { agent: parent, sessionId } = await agentOf(saved.sessionId).then(
    (agent) => ({ agent, sessionId: saved.sessionId }),
    (error: unknown) => {
      if (openFallback === undefined) throw error;
      return openFallback(saved.cwd);
    },
  );
  // Someone else may have carried it on while the session was being opened: two runs must never share its branches.
  look();
  const args: Record<string, unknown> & { max_waves?: number | null } = { ...(change.args ?? (saved.args as Record<string, unknown> | undefined)), ...(change.agents !== undefined && { agents: change.agents }) };
  const { waves = meta?.waves ?? 0, status = meta?.stopPolicy } = (run?.value ?? {}) as { waves?: number; status?: string };
  const usedUp = change.args?.max_waves === undefined && (status === "max_waves" || status === "after_queue");
  const more = change.moreWaves ?? (usedUp ? WAVES : 0);
  const { max_waves: limit = WAVES } = args;
  if (more > 0 && limit !== null) args.max_waves = Math.max(waves, limit) + more;
  const named = change.gpus ?? (change.args && gpuBudget(change.args));
  const gpus = typeof named === "number" ? named : undefined;
  const started = workflows.run({ args: gpus === undefined ? args : withGpus(args, gpus), resume: id, ...(gpus !== undefined && { gpus }), provider: change.provider ?? saved.provider, parent });
  board.resumedAs(id, started.runId);
  if (meta !== undefined) markJournalResumed(journals!, id, started.runId);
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
    if ((run.value as { status?: string } | undefined)?.status === "fatal_env" || isFatalMessage(run.error)) {
      throw new Error(`it stopped on a fatal environment error (${run.error ?? "fatal_env"}); fix the environment and run \`tack spur resume ${id}\``);
    }
    if (journals !== undefined && hasJournal(journals, id) && fruitless(journals, id) >= FRUITLESS) throw new Error(`it finished no step in its last ${FRUITLESS} starts; carry it on with \`tack spur resume ${id}\``);
    const started = await resumeRun(board, workflows, agentOf, id, {}, { journals });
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
