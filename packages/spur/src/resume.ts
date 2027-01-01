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
import { fruitless, hasJournal, markJournalResumed, readJournalMeta } from "./loop/journal.js";
import type { StopPolicy } from "./loop/types.js";
import { LOOP } from "./loop/meta.js";
import type { RunBoard, RunView } from "./runs.js";

type Started = ReturnType<Workflows["run"]>;
type AgentOf = (sessionId: string) => Promise<Agent>;

/** A run that is not on the board any more, as its journal knows it. */
export function fromJournal(id: string, journals: string | undefined): RunView | undefined {
  if (journals === undefined || !hasJournal(journals, id)) return undefined;
  const meta = readJournalMeta(journals, id);
  return {
    id, name: LOOP.name, description: LOOP.description, phases: LOOP.phases!,
    status: meta.stopPolicy === undefined || meta.stopPolicy === "immediate" ? "error" : "completed",
    stopPolicy: meta.stopPolicy, resumedAs: meta.resumedAs, startedAt: meta.startedAt!, agents: [], lines: [],
    saved: { provider: meta.provider!, sessionId: meta.sessionId!, cwd: meta.cwd!, args: meta.args },
    value: { waves: meta.waves },
  };
}

/** Why this run cannot be carried on, or undefined. */
function refusal(run: RunView): string | undefined {
  if (run.saved === undefined) return "it was not started by spur";
  if (run.status === "running") return "it is still going";
  return run.resumedAs && `it was carried on as ${run.resumedAs}: name that one`;
}

/** Whether there is a journal to carry this run on from, and something left to do. */
export function resumable(run: RunView, journals: string | undefined): boolean {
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
  /** How it is to end. A person who carries a run on starts without one. */
  stop?: StopPolicy;
  /** Waves on top of those it had. */
  moreWaves?: number;
}

export interface ResumeOptions {
  /** Where the journals are: with one, a run that the board has forgotten is carried on too. */
  journals?: string;
  /** Opens a session in the run's directory when its own is gone. */
  openFallback?(cwd: string): Promise<{ agent: Agent; sessionId: string }>;
}

/** Waves of a run that named no number (./loop/settings.ts), and those it gets more when it had used them up. */
const WAVES = 3;

export async function resumeRun(board: RunBoard, workflows: Pick<Workflows, "run">, agentOf: AgentOf, id: string, change: Change = {}, { journals, openFallback }: ResumeOptions = {}): Promise<Started & { sessionId: string }> {
  const look = () => {
    const run = board.get(id) ?? fromJournal(id, journals);
    if (run === undefined) throw new Error(`run ${id} is not on the board`);
    const why = refusal(run);
    if (why !== undefined) throw new Error(`run ${id} cannot be carried on: ${why}`);
    return run;
  };
  const run = look();
  const saved = run.saved!;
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
  const { waves = 0, status = run.stopPolicy } = (run.value ?? {}) as { waves?: number; status?: string };
  const usedUp = change.args?.max_waves === undefined && (status === "max_waves" || status === "after_queue");
  const more = change.moreWaves ?? (usedUp ? WAVES : 0);
  const { max_waves: limit = WAVES } = args;
  if (more > 0 && limit !== null) args.max_waves = Math.max(waves, limit) + more;
  const named = change.gpus ?? (change.args && gpuBudget(change.args));
  const gpus = typeof named === "number" ? named : undefined;
  const started = workflows.run({ args: gpus === undefined ? args : withGpus(args, gpus), resume: id, ...(change.stop !== undefined && { stop: change.stop }), ...(gpus !== undefined && { gpus }), provider: change.provider ?? saved.provider, parent });
  if (board.get(id) !== undefined) board.resumedAs(id, started.runId);
  if (journals !== undefined && hasJournal(journals, id)) markJournalResumed(journals, id, started.runId);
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
    const started = await resumeRun(board, workflows, agentOf, id, { stop: run.stopPolicy }, { journals });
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
